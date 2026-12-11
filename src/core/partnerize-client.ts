import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { getRuntimeConfig, loadSiteProfiles, resolveEnvFilePath } from "./config.js";
import { extractCamrefFromTrackingUrl } from "./deeplink.js";
import { PartnerizeApiError, PartnerizeError } from "./errors.js";
import {
  CONVERSION_INTERVAL_FIELDS,
  NON_CONVERSION_INTERVAL_FIELDS,
  TqItemSchema,
} from "./schemas.js";
import {
  type SiteAliasOverride,
  type SyncSitesSummary,
  normalizeDomainFromUrl,
  syncSitesRegistryFromWebsites,
} from "./site-registry.js";
import {
  DEFAULT_READ_CACHE_TTL_MS,
  PartnerizeSqliteStore,
  REFERENCE_CACHE_TTL_MS,
} from "./sqlite-store.js";

const HTTP_TIMEOUT_MS = 25_000;
const REST_BUCKET = "partnerize:rest";
const ANALYTICS_BUCKET = "partnerize:analytics";

const V3_ERROR_HINTS: Record<string, string> = {
  "f0b71be3-c8be-4ff2-893e-2bc7f7a18156":
    "Action blocked: Updated Campaign Terms & Conditions must be acknowledged first via /v3/partner/campaign-terms-and-conditions-acknowledgments.",
  "7703c766-b5d5-4cef-ace7-ae0dd82304e9":
    "v3 strict schema rejection: Request body included an unrecognized attribute.",
  "39b4b7c2-e5b9-41b1-83d4-db3b23b5ebfa":
    "Invalid HTTP Basic credentials: verify PARTNERIZE_APPLICATION_KEY (username) and PARTNERIZE_USER_API_KEY (password).",
  "3b22ff00-96a5-4fa4-96cc-f36e68dbd2e2":
    "Partnerize v3/Analytics rate limit exceeded.",
};

const SENSITIVE_PAYMENT_KEY_PATTERN =
  /(account|routing|iban|swift|bic|sort[_-]?code|bsb|aba|tax[_-]?id|ssn|vat|tin|ein|secret|token|password|bank[_-]?code|branch[_-]?code|transit|clabe|ifsc)/i;

export const V3_PARTICIPATION_FIELDS = [
  "camref",
  "vertical",
  "promotional_countries",
  "default_currency",
  "brand_id",
  "status",
  "icon",
  "week_start",
  "hidden_campaign",
  "reporting_timezone",
  "network_status",
  "google_tracking_link",
  "google_final_url_suffix",
] as const;

export type ReferenceResource =
  | "country"
  | "currency"
  | "timezone"
  | "device"
  | "user_context"
  | "traffic_source"
  | "conversion_type"
  | "conversion_metric"
  | "partnership_model"
  | "vertical"
  | "website_types";

export interface TrackingLinkParam {
  key: string;
  value: string;
}

export interface CampaignJoinTarget {
  campaignId: string;
  advertiserId?: string;
}

export type TransactionQueryType = "untracked" | "incorrect_commission" | "declined";

export interface TransactionQueryCreateItem {
  camref: string;
  transactionQueryType: TransactionQueryType;
  conversionReference: string;
  conversionDateTime?: string;
  conversionValue?: number;
  conversionCurrency?: string;
  expectedCommission?: number;
  publisherReference?: string;
  notes?: string;
}

export interface AnalyticsDateRange {
  start: string;
  end: string;
  field?: string;
}

export interface AnalyticsFilterClause {
  field: string;
  value: string | number | Array<string | number>;
  operator?:
    | "EQUALS"
    | "STARTS_WITH"
    | "ENDS_WITH"
    | "CONTAINS"
    | "SEARCH"
    | "GREATER_THAN"
    | "GREATER_THAN_OR_EQUALS"
    | "LESS_THAN"
    | "LESS_THAN_OR_EQUALS";
  not?: boolean;
}

export interface AnalyticsOrderClause {
  field: string;
  direction: "ASCENDING" | "DESCENDING";
}

export interface PartnerWebsitePayload {
  publisher_id?: string;
  website_id?: string;
  website_url?: string;
  website_name?: string | null;
  description?: string;
  website_country?: string;
  website_type?: number;
  website_vertical?: number;
  active?: "y" | "n";
  primary?: "y" | "n";
}

export interface OnboardWebsiteInput {
  websiteUrl: string;
  websiteName?: string | null;
  description?: string;
  websiteCountry?: string;
  websiteType?: number;
  websiteVertical?: number;
  active?: "y" | "n";
  primary?: "y" | "n";
  alias?: string;
  pubrefPrefix?: string;
}

export interface MutationEnvelope<TData = unknown> {
  executed: boolean;
  dryRun: boolean;
  auditLogId: number;
  method: string;
  path: string;
  httpStatus: number | null;
  requestPayload: unknown;
  data: TData | null;
}

export interface CurrencyBatchSummary {
  publisherCommission: string;
  saleValue: string;
  count: number;
}

function parseIntHeader(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function defaultStartDateUtc(daysBack: number = 30): string {
  return new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
}

export function normalizeAnalyticsTimestamp(value: string, bound: "start" | "end"): string {
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return bound === "start" ? `${trimmed}T00:00:00` : `${trimmed}T23:59:59`;
  }
  return trimmed;
}

/**
 * Estimates Partnerize v3 Analytics token cost based on OpenAPI 1.4.99 rate-limiting rules:
 * - < 1 year:  count/timeseries = 2, explode/filter = 3
 * - 1-2 years: count/timeseries = 3, explode/filter = 5
 * - 2+ years:  count/timeseries = 5, explode/filter = 10
 * Adds comparison overhead (capped at 15) when comparison_date_time_ranges are supplied.
 */
export function estimateAnalyticsTokenCost(
  endpoint: "count" | "explode" | "timeseries" | "filter",
  dateTimeRanges: ReadonlyArray<AnalyticsDateRange>,
  comparisonDateTimeRanges?: ReadonlyArray<AnalyticsDateRange>
): number {
  const allRanges = [...dateTimeRanges, ...(comparisonDateTimeRanges ?? [])];
  let maxSpanDays = 0;

  for (const r of allRanges) {
    const startMs = Date.parse(normalizeAnalyticsTimestamp(r.start, "start"));
    const endMs = Date.parse(normalizeAnalyticsTimestamp(r.end, "end"));
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      const days = (endMs - startMs) / (24 * 60 * 60 * 1000);
      if (days > maxSpanDays) maxSpanDays = days;
    }
  }

  const isHeavyEndpoint = endpoint === "explode" || endpoint === "filter";
  let cost: number;
  if (maxSpanDays >= 730) {
    cost = isHeavyEndpoint ? 10 : 5;
  } else if (maxSpanDays >= 365) {
    cost = isHeavyEndpoint ? 5 : 3;
  } else {
    cost = isHeavyEndpoint ? 3 : 2;
  }

  if (comparisonDateTimeRanges && comparisonDateTimeRanges.length > 0) {
    cost = Math.min(15, Math.ceil(cost * 1.5));
  }

  return cost;
}

function extractCursorFromNextPage(nextPageUrl: unknown): string | null {
  if (typeof nextPageUrl !== "string" || !nextPageUrl) return null;
  const match = /[?&]cursor_id=([^&]+)/.exec(nextPageUrl);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

export function sumMoneyValues(values: ReadonlyArray<string | number | null | undefined>): string {
  const SCALE = 1_000_000n;
  let totalMicros = 0n;

  for (const raw of values) {
    if (raw === null || raw === undefined) continue;
    const match = /^(-)?(\d+)(?:\.(\d+))?$/.exec(String(raw).trim());
    if (!match) continue;
    const sign = match[1] === "-" ? -1n : 1n;
    const whole = BigInt(match[2] ?? "0");
    const frac = BigInt((match[3] ?? "").padEnd(6, "0").slice(0, 6));
    totalMicros += sign * (whole * SCALE + frac);
  }

  const isNegative = totalMicros < 0n;
  const abs = isNegative ? -totalMicros : totalMicros;
  const wholePart = (abs / SCALE).toString();
  const trimmedFrac = (abs % SCALE).toString().padStart(6, "0").replace(/0+$/, "");
  const formatted =
    trimmedFrac.length === 0
      ? `${wholePart}.00`
      : `${wholePart}.${trimmedFrac.length === 1 ? `${trimmedFrac}0` : trimmedFrac}`;

  return isNegative && abs > 0n ? `-${formatted}` : formatted;
}

function parseNumericMoney(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/%$/, "");
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function maskSecretValue(val: unknown): string {
  const str = String(val ?? "");
  if (str.length <= 4) return "[REDACTED]";
  return `[REDACTED***${str.slice(-4)}]`;
}

/**
 * Recursively redacts banking and tax identifiers inside Partnerize payment_detail payloads
 * BEFORE returning or caching in SQLite.
 */
export function redactPaymentDetails<T>(payload: T): T {
  const seen = new WeakSet<object>();

  const walk = (node: unknown, parentKey?: string): unknown => {
    if (node === null || node === undefined) return node;
    if (typeof node !== "object") {
      if (parentKey && SENSITIVE_PAYMENT_KEY_PATTERN.test(parentKey) && String(node).trim().length > 0) {
        return maskSecretValue(node);
      }
      return node;
    }
    if (seen.has(node)) return "[CIRCULAR]";
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => walk(item, parentKey));
    }

    const rec = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k === "payment_detail_values" && v && typeof v === "object" && !Array.isArray(v)) {
        const inner = v as Record<string, unknown>;
        const redactedInner: Record<string, unknown> = {};
        for (const [ik, iv] of Object.entries(inner)) {
          redactedInner[ik] =
            SENSITIVE_PAYMENT_KEY_PATTERN.test(ik) && iv !== null && iv !== undefined && String(iv).trim() !== ""
              ? maskSecretValue(iv)
              : walk(iv, ik);
        }
        out[k] = redactedInner;
      } else {
        out[k] = walk(v, k);
      }
    }
    return out;
  };

  return walk(payload) as T;
}

/**
 * Lightweight RFC-4180 CSV parser supporting quoted fields, escaped quotes, and custom delimiters.
 */
export function parseCsvRows(csvText: string, delimiterChar: string = ","): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiterChar) {
      row.push(field);
      field = "";
    } else if (ch === "\r" && csvText[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else if (ch === "\n" || ch === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const nonEmpty = rows.filter((r) => r.some((cell) => cell.trim().length > 0));
  if (nonEmpty.length < 2) return [];
  const headers = nonEmpty[0]!.map((h) => h.trim());
  return nonEmpty.slice(1).map((cells) => {
    const obj: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      const key = headers[j];
      if (key) obj[key] = cells[j] ?? "";
    }
    return obj;
  });
}

function buildPartnerizeApiError(status: number, statusText: string, body: unknown): PartnerizeApiError {
  if (body && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    if (rec.error && typeof rec.error === "object") {
      const errObj = rec.error as Record<string, unknown>;
      const msg = typeof errObj.message === "string" ? errObj.message : statusText;
      const hints: string[] = [];
      const apiErrorCodes: string[] = [];

      if (Array.isArray(errObj.errors)) {
        for (const item of errObj.errors) {
          if (item && typeof item === "object") {
            const code = (item as Record<string, unknown>).code;
            if (typeof code === "string") {
              apiErrorCodes.push(code);
              if (V3_ERROR_HINTS[code]) {
                hints.push(V3_ERROR_HINTS[code]!);
              }
            }
          }
        }
      }

      const detailBlock =
        Array.isArray(errObj.errors) && errObj.errors.length > 0
          ? ` | Details: ${JSON.stringify(errObj.errors)}`
          : errObj.fields
            ? ` | Fields: ${JSON.stringify(errObj.fields)}`
            : "";
      const hintStr = hints.length > 0 ? hints.join(" ") : undefined;
      const hintBlock = hintStr ? ` | Remediation: ${hintStr}` : "";

      return new PartnerizeApiError(`Partnerize API HTTP ${status}: ${msg}${detailBlock}${hintBlock}`, {
        status,
        apiErrorCodes,
        hint: hintStr,
      });
    }
  }
  return new PartnerizeApiError(`Partnerize API HTTP ${status} (${statusText})`, { status });
}

function isRetryableServerStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504;
}

function resolveSameOriginJobPath(rawHref: string, baseUrl: string): string {
  const trimmed = rawHref.trim();
  if (!trimmed) {
    throw new PartnerizeError("Job hypermedia.response URL is empty.", {
      category: "PRECONDITION",
      code: "INVALID_JOB_RESPONSE_URL",
    });
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return `/${trimmed.replace(/^\/+/, "")}`;
  }
  let parsedTarget: URL;
  let parsedBase: URL;
  try {
    parsedTarget = new URL(trimmed);
    parsedBase = new URL(baseUrl);
  } catch {
    throw new PartnerizeError(`Invalid job hypermedia.response URL '${rawHref}'.`, {
      category: "PRECONDITION",
      code: "INVALID_JOB_RESPONSE_URL",
    });
  }
  if (parsedTarget.origin !== parsedBase.origin) {
    throw new PartnerizeError(
      `Refusing to follow cross-origin job hypermedia.response URL '${parsedTarget.origin}' (expected '${parsedBase.origin}').`,
      { category: "AUTH", code: "CROSS_ORIGIN_JOB_URL" }
    );
  }
  return `${parsedTarget.pathname}${parsedTarget.search}`;
}

export class PartnerizeClient {
  constructor(
    private readonly store: PartnerizeSqliteStore,
    private readonly fetchFn: typeof fetch = globalThis.fetch.bind(globalThis)
  ) {}

  private buildCacheKey(method: string, path: string, queryOrBody?: unknown): string {
    const serialized =
      queryOrBody instanceof URLSearchParams
        ? queryOrBody.toString()
        : queryOrBody !== undefined
          ? JSON.stringify(queryOrBody)
          : "";
    const hash = createHash("sha256").update(`${method}:${path}:${serialized}`).digest("hex").slice(0, 28);
    return `${method.toLowerCase()}:${path}:${hash}`;
  }

  private async requestRaw(params: {
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    path: string;
    query?: URLSearchParams;
    body?: unknown;
    expectText?: boolean;
    isAnalytics?: boolean;
    estimatedTokenCost?: number;
  }): Promise<{ status: number; headers: Headers; data: unknown }> {
    const cfg = getRuntimeConfig();
    const bucket = params.isAnalytics ? ANALYTICS_BUCKET : REST_BUCKET;
    const tps = params.isAnalytics ? cfg.analyticsTpsLimit : cfg.restTpsLimit;
    const tokenCost = params.estimatedTokenCost ?? 1;
    const canRetryTransient = params.method === "GET" || params.isAnalytics === true;

    const qs = params.query && params.query.size > 0 ? `?${params.query.toString()}` : "";
    const url = `${cfg.baseUrl}${params.path}${qs}`;

    for (let attempt = 0; attempt < 3; attempt++) {
      await this.store.acquireRateLimitSlot(bucket, tps, tokenCost);

      const reqHeaders: Record<string, string> = {
        Authorization: cfg.basicAuthHeader,
        Accept: params.expectText ? "*/*" : "application/json",
        "Accept-Encoding": "gzip",
      };
      if (params.body !== undefined) {
        reqHeaders["Content-Type"] = "application/json";
      }

      let response: Response;
      try {
        response = await this.fetchFn(url, {
          method: params.method,
          headers: reqHeaders,
          body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
      } catch (networkErr) {
        if (canRetryTransient && attempt < 2) {
          const backoffMs = 500 * (attempt + 1) + Math.floor(Math.random() * 250);
          await delay(backoffMs);
          continue;
        }
        throw new PartnerizeError(
          `Network error calling Partnerize ${params.method} ${params.path}: ${
            networkErr instanceof Error ? networkErr.message : String(networkErr)
          }`,
          { category: "TRANSIENT", code: "NETWORK_ERROR", retryable: true, cause: networkErr }
        );
      }

      const retryAfterSec =
        parseIntHeader(response.headers, "x-ratelimit-retry-after") ??
        parseIntHeader(response.headers, "retry-after");

      this.store.syncRateLimitHeaders(
        bucket,
        {
          limit: parseIntHeader(response.headers, "x-ratelimit-limit"),
          remaining: parseIntHeader(response.headers, "x-ratelimit-remaining"),
          resetSeconds: parseIntHeader(response.headers, "x-ratelimit-reset"),
          retryAfterSeconds: retryAfterSec,
        },
        tokenCost
      );

      if (response.status === 429 && attempt < 2) {
        const backoffMs =
          retryAfterSec && retryAfterSec > 0
            ? retryAfterSec * 1000
            : 2500 * (attempt + 1) + Math.floor(Math.random() * 500);
        await delay(backoffMs);
        continue;
      }

      if (canRetryTransient && isRetryableServerStatus(response.status) && attempt < 2) {
        const backoffMs = 600 * (attempt + 1) + Math.floor(Math.random() * 300);
        await delay(backoffMs);
        continue;
      }

      const rawText = await response.text();

      if (response.status === 204 || rawText.trim().length === 0) {
        if (!response.ok) {
          throw buildPartnerizeApiError(response.status, response.statusText, null);
        }
        return {
          status: response.status,
          headers: response.headers,
          data: { status: "ok", httpStatus: response.status },
        };
      }

      if (params.expectText) {
        if (!response.ok) {
          throw new PartnerizeApiError(
            `Partnerize API HTTP ${response.status}: ${rawText.slice(0, 400)}`,
            { status: response.status }
          );
        }
        return { status: response.status, headers: response.headers, data: rawText };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new PartnerizeApiError(
          `Partnerize API HTTP ${response.status}: Expected JSON from ${params.path}, received non-JSON body.`,
          { status: response.status }
        );
      }

      if (!response.ok) {
        throw buildPartnerizeApiError(response.status, response.statusText, parsed);
      }

      return { status: response.status, headers: response.headers, data: parsed };
    }

    throw new PartnerizeError(`Partnerize API ${params.method} ${params.path} exhausted retry budget.`, {
      category: "TRANSIENT",
      code: "RETRY_EXHAUSTED",
      retryable: true,
    });
  }

  private async cachedGet<TResponse>(params: {
    path: string;
    query?: URLSearchParams;
    refresh?: boolean;
    ttlMs?: number;
    transformBeforeCache?: (raw: TResponse) => TResponse;
  }): Promise<{ fromCache: boolean; data: TResponse }> {
    const key = this.buildCacheKey("get", params.path, params.query);
    if (!params.refresh) {
      const hit = this.store.getCached<TResponse>(key);
      if (hit) return { fromCache: true, data: hit.payload };
    }

    const res = await this.requestRaw({
      method: "GET",
      path: params.path,
      query: params.query,
    });

    const payload = params.transformBeforeCache
      ? params.transformBeforeCache(res.data as TResponse)
      : (res.data as TResponse);
    this.store.setCached(key, params.path, payload, params.ttlMs ?? DEFAULT_READ_CACHE_TTL_MS);
    return { fromCache: false, data: payload };
  }

  private async executeMutation<TResponse>(params: {
    operation: string;
    method: "POST" | "PATCH" | "PUT" | "DELETE";
    path: string;
    publisherId?: string;
    body?: unknown;
    dryRun?: boolean;
    destructive?: boolean;
    confirmed?: boolean;
    invalidatePrefixes?: string[];
  }): Promise<MutationEnvelope<TResponse>> {
    const cfg = getRuntimeConfig();

    if (params.dryRun) {
      const auditLogId = this.store.recordMutation({
        operation: params.operation,
        method: params.method,
        path: params.path,
        publisherId: params.publisherId,
        dryRun: true,
        httpStatus: null,
        requestBody: params.body ?? {},
        responseBody: { preview: "Dry-run enabled; no upstream mutation sent." },
      });

      return {
        executed: false,
        dryRun: true,
        auditLogId,
        method: params.method,
        path: params.path,
        httpStatus: null,
        requestPayload: params.body ?? {},
        data: null,
      };
    }

    if (!cfg.writesEnabled) {
      throw new PartnerizeError(
        `Write blocked for '${params.operation}'. Set PARTNERIZE_ENABLE_WRITES=true in .env (or pass dryRun=true to preview).`,
        {
          category: "PRECONDITION",
          code: "WRITES_DISABLED",
          hint: "Pass --dry-run (or dryRun: true) to preview, or set PARTNERIZE_ENABLE_WRITES=true in .env.",
        }
      );
    }

    if (params.destructive) {
      if (!cfg.destructiveAllowed) {
        throw new PartnerizeError(
          `Destructive operation '${params.operation}' blocked. Set PARTNERIZE_ALLOW_DESTRUCTIVE=true in .env.`,
          {
            category: "PRECONDITION",
            code: "DESTRUCTIVE_DISABLED",
            hint: "Set PARTNERIZE_ALLOW_DESTRUCTIVE=true in .env and pass --confirm / confirm: true.",
          }
        );
      }
      if (!params.confirmed) {
        throw new PartnerizeError(
          `Destructive operation '${params.operation}' requires explicit confirm=true (--confirm).`,
          {
            category: "USAGE",
            code: "CONFIRMATION_REQUIRED",
            hint: "Pass --confirm (CLI) or confirm: true (MCP) after reviewing the dry-run preview.",
          }
        );
      }
    }

    const res = await this.requestRaw({
      method: params.method,
      path: params.path,
      body: params.body,
    });

    const auditLogId = this.store.recordMutation({
      operation: params.operation,
      method: params.method,
      path: params.path,
      publisherId: params.publisherId,
      dryRun: false,
      httpStatus: res.status,
      requestBody: params.body ?? {},
      responseBody: res.data,
    });

    for (const prefix of params.invalidatePrefixes ?? []) {
      this.store.invalidateCachePrefix(prefix);
    }

    return {
      executed: true,
      dryRun: false,
      auditLogId,
      method: params.method,
      path: params.path,
      httpStatus: res.status,
      requestPayload: params.body ?? {},
      data: res.data as TResponse,
    };
  }

  // -------------------------------------------------------------------------
  // 1. PARTICIPATIONS (v3), CAMPAIGNS (v1), MY BRANDS (v3), PROFILE & DOCTOR
  // -------------------------------------------------------------------------

  async listParticipationsV3(params: {
    publisherId: string;
    statuses?: ReadonlyArray<"a" | "p" | "r" | "t">;
    campaignStatuses?: ReadonlyArray<"a" | "r">;
    networkStatuses?: ReadonlyArray<"a" | "p" | "r">;
    refresh?: boolean;
  }) {
    const query = new URLSearchParams();
    for (const st of params.statuses ?? ["a"]) {
      query.append("status[]", st);
    }
    for (const cs of params.campaignStatuses ?? ["a"]) {
      query.append("campaign_status[]", cs);
    }
    for (const ns of params.networkStatuses ?? []) {
      query.append("network_status[]", ns);
    }
    for (const field of V3_PARTICIPATION_FIELDS) {
      query.append("fields[]", field);
    }

    const path = `/v3/partner/${encodeURIComponent(params.publisherId)}/participations`;
    const { fromCache, data } = await this.cachedGet<{ data?: Array<Record<string, unknown>> }>({
      path,
      query,
      refresh: params.refresh,
    });

    const items = (data.data ?? []).map((item) => {
      const info = (item.campaign_info as Record<string, unknown> | undefined) ?? {};
      const trackingLink = typeof info.tracking_link === "string" ? info.tracking_link : null;
      const explicitCamref = typeof item.camref === "string" ? item.camref : null;

      return {
        campaignId: item.campaign_id ?? null,
        brandId: item.brand_id ?? null,
        title: info.title ?? null,
        camref: explicitCamref ?? extractCamrefFromTrackingUrl(trackingLink),
        participationStatus: item.status ?? null,
        networkStatus: item.network_status ?? null,
        agreedLatestTerms: item.agreed_latest_terms ?? null,
        customTerms: item.custom_terms ?? null,
        approvedAt: item.approved ?? null,
        defaultCurrency: item.default_currency ?? null,
        vertical: item.vertical ?? null,
        promotionalCountries: item.promotional_countries ?? null,
        destinationUrl: info.destination_url ?? null,
        trackingLink,
        allowDeepLinking: info.allow_deep_linking ?? null,
        campaignLanguages: info.campaign_languages ?? null,
        googleTrackingLink: item.google_tracking_link ?? null,
      };
    });

    return {
      publisherId: params.publisherId,
      fromCache,
      count: items.length,
      termsBlockedCount: items.filter((i) => i.agreedLatestTerms === "n").length,
      participations: items,
    };
  }

  async listCampaignsV1(params: {
    publisherId: string;
    status?: "a" | "p" | "r";
    refresh?: boolean;
  }) {
    const status = params.status ?? "a";
    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/campaign/${status}`;
    const { fromCache, data } = await this.cachedGet<Record<string, unknown>>({
      path,
      refresh: params.refresh,
    });

    const rawList = Array.isArray(data.campaigns) ? data.campaigns : [];
    const campaigns = rawList.map((entry) => {
      const wrapper = entry as Record<string, unknown>;
      const c = (wrapper.campaign as Record<string, unknown> | undefined) ?? wrapper;
      return {
        campaignId: c.campaign_id ?? null,
        advertiserId: c.advertiser_id ?? null,
        title: c.title ?? null,
        destinationUrl: c.destination_url ?? null,
        defaultCommissionRate: c.default_commission_rate ?? null,
        defaultCommissionValue: c.default_commission_value ?? null,
        defaultCurrency: c.default_currency ?? null,
        cookiePeriod: c.cookie_period ?? null,
        allowDeepLinking: c.allow_deep_linking ?? null,
        restrictedDeepLinking: c.restricted_deep_linking ?? null,
        tqEnabled: c.tq_enabled ?? null,
        tqAutoApproveDays: c.tq_auto_approve ?? null,
        trackingSubdomain: c.tracking_subdomain ?? null,
        customTermsId: c.campaign_custom_terms_and_conditions_id ?? null,
        reportingTimezone: c.reporting_timezone ?? null,
      };
    });

    return {
      publisherId: params.publisherId,
      status,
      fromCache,
      count: campaigns.length,
      campaigns,
    };
  }

  async listMyBrandsV3(params: {
    publisherId?: string;
    brandIds?: ReadonlyArray<string>;
    refresh?: boolean;
  }) {
    const query = new URLSearchParams();
    if (params.publisherId) query.set("partner", params.publisherId);
    for (const id of params.brandIds ?? []) {
      query.append("brand_ids[]", id);
    }

    return this.cachedGet<Record<string, unknown>>({
      path: "/v3/partner/my-brands",
      query,
      refresh: params.refresh,
    });
  }

  async getCamrefCsv(publisherId: string): Promise<string> {
    const res = await this.requestRaw({
      method: "GET",
      path: `/reference/publisher/camref/${encodeURIComponent(publisherId)}`,
      expectText: true,
    });
    return String(res.data);
  }

  async getPublisherProfile(params: { publisherId: string; refresh?: boolean }) {
    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}`;
    return this.cachedGet<Record<string, unknown>>({
      path,
      refresh: params.refresh,
    });
  }

  /**
   * Lists publisher payment details (/user/publisher/{publisher_id}/payment_detail),
   * redacting sensitive banking/tax identifiers BEFORE caching or returning.
   */
  async listPaymentDetails(params: { publisherId: string; refresh?: boolean }) {
    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/payment_detail`;
    const { fromCache, data } = await this.cachedGet<Record<string, unknown>>({
      path,
      refresh: params.refresh,
      ttlMs: 10 * 60 * 1000,
      transformBeforeCache: (raw) => redactPaymentDetails(raw),
    });

    const rawDetails = Array.isArray(data.payment_details) ? data.payment_details : [];
    const suspendedDetails: Array<{ id: unknown; currency: unknown; country: unknown; suspended: unknown }> = [];
    for (const entry of rawDetails) {
      const rec = ((entry as Record<string, unknown>).payment_detail ?? entry) as Record<string, unknown>;
      if (rec.suspended === "y" || rec.suspended === true) {
        suspendedDetails.push({
          id: rec.publisher_payment_detail_set_id ?? rec.payment_detail_id ?? null,
          currency: rec.currency ?? rec.paid_currency ?? null,
          country: rec.country ?? null,
          suspended: rec.suspended,
        });
      }
    }

    return {
      publisherId: params.publisherId,
      fromCache,
      redacted: true,
      totalSets: rawDetails.length,
      suspendedCount: suspendedDetails.length,
      suspendedDetails,
      data,
    };
  }

  /**
   * Diagnostic health check verifying credentials, partner profile (timezone/currency/network_status),
   * payout suspension alerts (with bank details redacted), and local .env/SQLite 0600 permissions.
   */
  async runDoctor(params: { publisherId: string; refresh?: boolean }) {
    const cfg = getRuntimeConfig();
    const envPath = resolveEnvFilePath();
    const dbPath = this.store.getDbPath();

    const inspectMode = (filePath: string): { exists: boolean; modeOctal: string | null; secure0600: boolean | null } => {
      if (filePath === ":memory:" || !existsSync(filePath)) {
        return { exists: false, modeOctal: null, secure0600: null };
      }
      try {
        const mode = statSync(filePath).mode & 0o777;
        return {
          exists: true,
          modeOctal: `0${mode.toString(8)}`,
          secure0600: (mode & 0o077) === 0,
        };
      } catch {
        return { exists: true, modeOctal: null, secure0600: null };
      }
    };

    const [profileRes, paymentRes] = await Promise.all([
      this.getPublisherProfile({ publisherId: params.publisherId, refresh: params.refresh }),
      this.listPaymentDetails({ publisherId: params.publisherId, refresh: params.refresh }).catch((err) => {
        if (err instanceof PartnerizeApiError && (err.status === 403 || err.status === 404)) {
          return {
            publisherId: params.publisherId,
            fromCache: false,
            redacted: true,
            totalSets: 0,
            suspendedCount: 0,
            suspendedDetails: [],
            data: null,
            warning: err.message,
          };
        }
        throw err;
      }),
    ]);

    const pub =
      ((profileRes.data.publisher as Record<string, unknown> | undefined) ?? profileRes.data) as Record<
        string,
        unknown
      >;

    const warnings: string[] = [];
    const envCheck = inspectMode(envPath);
    const dbCheck = inspectMode(dbPath);
    const walCheck = inspectMode(`${dbPath}-wal`);

    if (envCheck.exists && envCheck.secure0600 === false) {
      warnings.push(`.env at ${envPath} has permissive mode ${envCheck.modeOctal}; run: chmod 600 "${envPath}"`);
    }
    if (dbCheck.exists && dbCheck.secure0600 === false) {
      warnings.push(`SQLite DB at ${dbPath} has permissive mode ${dbCheck.modeOctal}; expected 0600.`);
    }
    if (walCheck.exists && walCheck.secure0600 === false) {
      warnings.push(`SQLite WAL at ${dbPath}-wal has permissive mode ${walCheck.modeOctal}; expected 0600.`);
    }
    if (paymentRes.suspendedCount > 0) {
      warnings.push(`${paymentRes.suspendedCount} payout detail set(s) are currently suspended (suspended='y').`);
    }

    return {
      healthy: warnings.length === 0,
      publisherId: params.publisherId,
      baseUrl: cfg.baseUrl,
      writesEnabled: cfg.writesEnabled,
      destructiveAllowed: cfg.destructiveAllowed,
      configuredSites: Array.from(loadSiteProfiles().keys()),
      partnerProfile: {
        accountName: pub.account_name ?? null,
        companyName: pub.company_name ?? null,
        networkStatus: pub.network_status ?? null,
        defaultCurrency: pub.default_currency ?? null,
        reportingTimezone: pub.reporting_timezone ?? null,
        operatingCountry: pub.operating_country ?? null,
        weekStart: pub.week_start ?? null,
      },
      paymentHealth: {
        redacted: true,
        totalSets: paymentRes.totalSets,
        suspendedCount: paymentRes.suspendedCount,
        suspendedDetails: paymentRes.suspendedDetails,
      },
      localSecurity: {
        envFile: { path: envPath, ...envCheck },
        stateDb: { path: dbPath, ...dbCheck },
        stateWal: { path: `${dbPath}-wal`, ...walCheck },
      },
      rateLimitTelemetry: this.store.getRateLimitTelemetry(),
      warnings,
    };
  }

  // -------------------------------------------------------------------------
  // 2. BRAND DISCOVERY (v2), INVITATIONS (v2), CAMPAIGN REQUESTS & TERMS (v2/v3)
  // -------------------------------------------------------------------------

  async discoverBrands(params: {
    publisherId: string;
    advertiserId?: string;
    search?: string;
    limit?: number;
    offset?: number;
    refresh?: boolean;
  }) {
    if (params.advertiserId) {
      const path = `/v2/publishers/${encodeURIComponent(params.publisherId)}/discovery/advertisers/${encodeURIComponent(params.advertiserId)}`;
      return this.cachedGet<Record<string, unknown>>({ path, refresh: params.refresh });
    }

    // OpenAPI 1.4.99 defines no query params on /discovery/advertisers, and Partnerize
    // ignores `?search=`. We send only optional paging hints and filter client-side when
    // `search` is supplied so search queries actually return matching brands.
    const query = new URLSearchParams();
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.offset !== undefined) query.set("offset", String(params.offset));

    const path = `/v2/publishers/${encodeURIComponent(params.publisherId)}/discovery/advertisers`;
    const res = await this.cachedGet<Record<string, unknown>>({
      path,
      query,
      refresh: params.refresh,
    });

    const term = params.search?.trim().toLowerCase();
    if (!term) return res;

    const rawAdvertisers = Array.isArray(res.data.advertisers) ? res.data.advertisers : [];
    const filtered = rawAdvertisers.filter((adv) => {
      const rec = adv as Record<string, unknown>;
      const fields: string[] = [
        typeof rec.id === "string" ? rec.id : "",
        typeof rec.name === "string" ? rec.name : "",
        typeof rec.display_name === "string" ? rec.display_name : "",
        typeof rec.description === "string" ? rec.description : "",
      ];
      if (Array.isArray(rec.campaigns)) {
        for (const camp of rec.campaigns) {
          const c = camp as Record<string, unknown>;
          if (typeof c.id === "string") fields.push(c.id);
          if (typeof c.title === "string") fields.push(c.title);
        }
      }
      return fields.some((f) => f.toLowerCase().includes(term));
    });

    return {
      fromCache: res.fromCache,
      data: {
        ...res.data,
        advertisers: filtered,
        clientSideFiltered: true,
        search: params.search,
        totalScanned: rawAdvertisers.length,
        filteredCount: filtered.length,
      },
    };
  }

  async listInvitations(params: { publisherId: string; refresh?: boolean }) {
    const path = `/v2/publishers/${encodeURIComponent(params.publisherId)}/invitations/advertisers/`;
    return this.cachedGet<Record<string, unknown>>({ path, refresh: params.refresh });
  }

  async respondToInvitations(params: {
    publisherId: string;
    action: "accept" | "decline";
    campaignIds: ReadonlyArray<string>;
    dryRun?: boolean;
    confirm?: boolean;
  }) {
    const encodedId = encodeURIComponent(params.publisherId);
    const path = `/v2/publishers/${encodedId}/invitations/${params.action}`;
    return this.executeMutation<Record<string, unknown>>({
      operation: `${params.action}_campaign_invitations`,
      method: "POST",
      path,
      publisherId: params.publisherId,
      body: { campaign_ids: params.campaignIds },
      dryRun: params.dryRun,
      destructive: params.action === "decline",
      confirmed: params.confirm,
      invalidatePrefixes: [
        `get:/v2/publishers/${encodedId}/invitations/`,
        `get:/v3/partner/${encodedId}/participations`,
        `get:/user/publisher/${encodedId}/campaign/`,
      ],
    });
  }

  /**
   * Spec-exact Campaign Requests v2 write: body requires
   * { "campaign_requests": [{ "advertiser_id": "...", "campaign_id": "..." }] } -> 201 Created.
   * Automatically resolves missing advertiser_id by paginating Brand Discovery v2.
   */
  async createCampaignRequests(params: {
    publisherId: string;
    requests: ReadonlyArray<CampaignJoinTarget>;
    dryRun?: boolean;
  }) {
    const neededCampaignIds = new Set<string>();
    for (const item of params.requests) {
      if (!item.advertiserId?.trim()) {
        neededCampaignIds.add(item.campaignId);
      }
    }

    const discoveryLookup = new Map<string, string>();
    if (neededCampaignIds.size > 0) {
      const pageSize = 200;
      const maxPages = 20;
      for (let page = 0; page < maxPages; page++) {
        const disc = await this.discoverBrands({
          publisherId: params.publisherId,
          limit: pageSize,
          offset: page * pageSize,
        });
        const advertisers = Array.isArray(disc.data.advertisers) ? disc.data.advertisers : [];
        let newlyDiscovered = 0;

        for (const adv of advertisers) {
          const advRec = adv as Record<string, unknown>;
          const advId = typeof advRec.id === "string" ? advRec.id : null;
          const camps = Array.isArray(advRec.campaigns) ? advRec.campaigns : [];
          if (!advId) continue;
          for (const camp of camps) {
            const cId = (camp as Record<string, unknown>).id;
            if (typeof cId === "string" && !discoveryLookup.has(cId)) {
              discoveryLookup.set(cId, advId);
              newlyDiscovered++;
            }
          }
        }

        const allResolved = Array.from(neededCampaignIds).every((cid) => discoveryLookup.has(cid));
        if (allResolved || advertisers.length < pageSize || newlyDiscovered === 0) {
          break;
        }
      }
    }

    const resolvedRequests: Array<{ advertiser_id: string; campaign_id: string }> = [];
    for (const item of params.requests) {
      const advertiserId = item.advertiserId?.trim() || discoveryLookup.get(item.campaignId);
      if (!advertiserId) {
        throw new PartnerizeError(
          `Could not auto-resolve advertiser_id for campaign_id '${item.campaignId}'. Supply advertiserId explicitly.`,
          { category: "PRECONDITION", code: "ADVERTISER_ID_NOT_FOUND" }
        );
      }
      resolvedRequests.push({
        advertiser_id: advertiserId,
        campaign_id: item.campaignId,
      });
    }

    const encodedId = encodeURIComponent(params.publisherId);
    const path = `/v2/publishers/${encodedId}/campaign-requests`;
    return this.executeMutation<{
      success_count?: number;
      failure_count?: number;
      execution_type?: string;
    }>({
      operation: "create_campaign_requests",
      method: "POST",
      path,
      publisherId: params.publisherId,
      body: { campaign_requests: resolvedRequests },
      dryRun: params.dryRun,
      invalidatePrefixes: [
        `get:/v2/publishers/${encodedId}/discovery/`,
        `get:/v3/partner/${encodedId}/participations`,
        `get:/user/publisher/${encodedId}/campaign/`,
      ],
    });
  }

  async getCombinedCampaignTermsV2(params: {
    publisherId: string;
    campaignIds: ReadonlyArray<string>;
    refresh?: boolean;
  }) {
    const query = new URLSearchParams({ campaigns: params.campaignIds.join(",") });
    const path = `/v2/publishers/${encodeURIComponent(params.publisherId)}/campaigns/terms`;
    return this.cachedGet<Record<string, unknown>>({ path, query, refresh: params.refresh });
  }

  async listCampaignTermsV3(params: {
    campaignId?: string;
    locale?: string;
    contentSearch?: string;
    refresh?: boolean;
  }) {
    const query = new URLSearchParams();
    if (params.campaignId) query.set("campaign_id", params.campaignId);
    if (params.locale) query.set("locale", params.locale);
    if (params.contentSearch) query.set("content", params.contentSearch);

    return this.cachedGet<Record<string, unknown>>({
      path: "/v3/partner/campaign-terms-and-conditions",
      query,
      refresh: params.refresh,
    });
  }

  /**
   * Direct v3 Campaign Terms & Conditions lookup by ID
   * (GET /v3/partner/campaign-terms-and-conditions/{id}).
   */
  async getCampaignTermsByIdV3(params: { termsId: string; refresh?: boolean }) {
    const path = `/v3/partner/campaign-terms-and-conditions/${encodeURIComponent(params.termsId)}`;
    return this.cachedGet<Record<string, unknown>>({
      path,
      refresh: params.refresh,
    });
  }

  /**
   * Direct v1 Partner Custom Terms lookup by ID
   * (GET /user/publisher/{publisher_id}/campaign/custom_terms/{custom_terms_id}).
   */
  async getCustomTermsV1(params: {
    publisherId: string;
    customTermsId: string;
    refresh?: boolean;
  }) {
    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/campaign/custom_terms/${encodeURIComponent(params.customTermsId)}`;
    return this.cachedGet<Record<string, unknown>>({
      path,
      refresh: params.refresh,
    });
  }

  async listCampaignTermAcknowledgmentsV3(params: {
    publisherId: string;
    termsId?: string;
    refresh?: boolean;
  }) {
    const query = new URLSearchParams({ partner_id: params.publisherId });
    if (params.termsId) query.set("campaign_terms_and_conditions_id", params.termsId);

    return this.cachedGet<Record<string, unknown>>({
      path: "/v3/partner/campaign-terms-and-conditions-acknowledgments",
      query,
      refresh: params.refresh,
    });
  }

  async acknowledgeCampaignTermsV3(params: {
    publisherId: string;
    campaignTermsAndConditionsId: string;
    dryRun?: boolean;
  }) {
    const encodedId = encodeURIComponent(params.publisherId);
    return this.executeMutation<Record<string, unknown>>({
      operation: "acknowledge_campaign_terms_v3",
      method: "POST",
      path: "/v3/partner/campaign-terms-and-conditions-acknowledgments",
      publisherId: params.publisherId,
      body: {
        partner_id: params.publisherId,
        campaign_terms_and_conditions_id: params.campaignTermsAndConditionsId,
      },
      dryRun: params.dryRun,
      invalidatePrefixes: [
        "get:/v3/partner/campaign-terms-and-conditions",
        `get:/v3/partner/${encodedId}/participations`,
        `get:/user/publisher/${encodedId}/campaign/`,
      ],
    });
  }

  // -------------------------------------------------------------------------
  // 3. CAMPAIGN COMMISSIONS, ATTRIBUTION & MONETIZATION ASSETS (v2 + v1)
  // -------------------------------------------------------------------------

  private async optionalSubEndpoint<T>(
    label: string,
    unavailable: string[],
    fn: () => Promise<{ fromCache: boolean; data: T }>
  ): Promise<{ fromCache: boolean; data: T | null }> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof PartnerizeApiError && (err.status === 404 || err.status === 403)) {
        unavailable.push(`${label} (HTTP ${err.status})`);
        return { fromCache: false, data: null };
      }
      throw err;
    }
  }

  async getCampaignYieldProfile(params: {
    publisherId: string;
    campaignId: string;
    atDateTime?: string;
    includeAllBreakdowns?: boolean;
    refresh?: boolean;
  }) {
    const baseCommPath = `/v2/campaigns/${encodeURIComponent(params.campaignId)}/publishers/${encodeURIComponent(params.publisherId)}/commissions`;
    const activeQuery = new URLSearchParams();
    if (params.atDateTime) activeQuery.set("at", params.atDateTime);

    const unavailableEndpoints: string[] = [];

    const [activeRes, attrRes] = await Promise.all([
      this.cachedGet<Record<string, unknown>>({
        path: `${baseCommPath}/active`,
        query: activeQuery,
        refresh: params.refresh,
      }),
      this.optionalSubEndpoint("attribution", unavailableEndpoints, () =>
        this.cachedGet<Record<string, unknown>>({
          path: `/v2/campaigns/${encodeURIComponent(params.campaignId)}/publishers/${encodeURIComponent(params.publisherId)}/attribution`,
          refresh: params.refresh,
        })
      ),
    ]);

    if (!params.includeAllBreakdowns) {
      return {
        campaignId: params.campaignId,
        publisherId: params.publisherId,
        fromCache: activeRes.fromCache,
        activeCommissions: activeRes.data,
        attribution: attrRes.data,
        ...(unavailableEndpoints.length > 0 ? { unavailableEndpoints } : {}),
      };
    }

    const [defaultRes, campRes, promoRes, tierRes, voucherCommRes, vouchersV1Res] =
      await Promise.all([
        this.optionalSubEndpoint("commissions/default", unavailableEndpoints, () =>
          this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/default`, refresh: params.refresh })
        ),
        this.optionalSubEndpoint("commissions/campaign", unavailableEndpoints, () =>
          this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/campaign`, refresh: params.refresh })
        ),
        this.optionalSubEndpoint("commissions/promotion", unavailableEndpoints, () =>
          this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/promotion`, refresh: params.refresh })
        ),
        this.optionalSubEndpoint("commissions/tier", unavailableEndpoints, () =>
          this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/tier`, refresh: params.refresh })
        ),
        this.optionalSubEndpoint("commissions/voucher", unavailableEndpoints, () =>
          this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/voucher`, refresh: params.refresh })
        ),
        this.optionalSubEndpoint("vouchers_v1", unavailableEndpoints, () =>
          this.listCampaignVouchers({
            publisherId: params.publisherId,
            campaignId: params.campaignId,
            refresh: params.refresh,
          })
        ),
      ]);

    return {
      campaignId: params.campaignId,
      publisherId: params.publisherId,
      activeCommissions: activeRes.data,
      attribution: attrRes.data,
      defaultCommission: defaultRes.data,
      campaignRuleCommissions: campRes.data,
      promotionalCommissions: promoRes.data,
      tieredCommissions: tierRes.data,
      voucherCommissions: voucherCommRes.data,
      voucherCodesV1: vouchersV1Res.data,
      ...(unavailableEndpoints.length > 0 ? { unavailableEndpoints } : {}),
    };
  }

  async listCampaignVouchers(params: {
    publisherId: string;
    campaignId: string;
    refresh?: boolean;
  }) {
    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/campaign/${encodeURIComponent(params.campaignId)}/voucher`;
    return this.cachedGet<Record<string, unknown>>({ path, refresh: params.refresh });
  }

  async listCampaignCreatives(params: {
    publisherId: string;
    campaignId?: string;
    activeOnly?: boolean;
    tags?: string;
    refresh?: boolean;
  }) {
    if (!params.campaignId) {
      const summaryPath = `/user/publisher/${encodeURIComponent(params.publisherId)}/creative`;
      return this.cachedGet<Record<string, unknown>>({ path: summaryPath, refresh: params.refresh });
    }
    const query = new URLSearchParams();
    if (params.activeOnly) query.set("status", "y");
    if (params.tags) query.set("tags", params.tags);

    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/campaign/${encodeURIComponent(params.campaignId)}/creative`;
    return this.cachedGet<Record<string, unknown>>({ path, query, refresh: params.refresh });
  }

  async listProductFeeds(params: {
    publisherId: string;
    campaignId?: string;
    activeOnly?: boolean;
    refresh?: boolean;
  }) {
    const query = new URLSearchParams();
    if (params.campaignId) query.set("campaign_id", params.campaignId);
    if (params.activeOnly) query.set("active", "y");

    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/feed`;
    return this.cachedGet<Record<string, unknown>>({ path, query, refresh: params.refresh });
  }

  async listCommissionGroups(params: { publisherId: string; refresh?: boolean }) {
    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/commission_group`;
    return this.cachedGet<Record<string, unknown>>({ path, refresh: params.refresh });
  }

  // -------------------------------------------------------------------------
  // 4. V3 ANALYTICS ENGINE (Separate Rate-Limit Pool, Strict Schemas)
  // -------------------------------------------------------------------------

  async queryAnalyticsV3(params: {
    publisherId: string;
    dataSource: "clicks" | "conversions" | "impressions";
    endpoint: "count" | "explode" | "timeseries" | "filter";
    dateTimeRanges: ReadonlyArray<AnalyticsDateRange>;
    comparisonDateTimeRanges?: ReadonlyArray<AnalyticsDateRange>;
    includeComparisonPercentageChange?: boolean;
    metrics?: ReadonlyArray<string>;
    groupBy?: ReadonlyArray<string>;
    filterBy?: ReadonlyArray<AnalyticsFilterClause>;
    orderBy?: ReadonlyArray<AnalyticsOrderClause>;
    intervalPeriod?: string;
    intervalField?: string;
    outputCurrency?: string;
    timezone?: string;
    top?: number;
    includeTotalRowCount?: boolean;
    zerofill?: boolean;
    refresh?: boolean;
  }) {
    // OpenAPI 1.4.99 restricts clicks and impressions date/interval fields strictly to "date_time".
    const allowedFields: ReadonlyArray<string> =
      params.dataSource === "conversions" ? CONVERSION_INTERVAL_FIELDS : NON_CONVERSION_INTERVAL_FIELDS;

    if (params.intervalField && !allowedFields.includes(params.intervalField)) {
      throw new PartnerizeError(
        `Invalid intervalField '${params.intervalField}' for dataSource '${params.dataSource}'. Allowed: ${allowedFields.join(", ")}.`,
        { category: "USAGE", code: "INVALID_INTERVAL_FIELD" }
      );
    }

    for (const range of [...params.dateTimeRanges, ...(params.comparisonDateTimeRanges ?? [])]) {
      if (range.field && !allowedFields.includes(range.field)) {
        throw new PartnerizeError(
          `Invalid date_time_ranges[].field '${range.field}' for dataSource '${params.dataSource}'. Allowed: ${allowedFields.join(", ")}.`,
          { category: "USAGE", code: "INVALID_DATE_RANGE_FIELD" }
        );
      }
    }

    const path = `/v3/partner/analytics/${params.dataSource}/${params.endpoint}`;

    const body: Record<string, unknown> = {
      scope: { partner: params.publisherId },
      date_time_ranges: params.dateTimeRanges.map((r) => ({
        start: normalizeAnalyticsTimestamp(r.start, "start"),
        end: normalizeAnalyticsTimestamp(r.end, "end"),
        ...(r.field ? { field: r.field } : {}),
      })),
    };

    if (params.endpoint !== "filter") {
      if (!params.metrics || params.metrics.length === 0) {
        const defaultMetric =
          params.dataSource === "conversions"
            ? ["total_conversions", "total_order_value", "total_partner_commission"]
            : params.dataSource === "clicks"
              ? ["total_clicks", "total_clicks_converted", "click_conversion_rate"]
              : ["total_impressions"];
        body.metrics = defaultMetric;
      } else {
        body.metrics = params.metrics;
      }
    }

    if (params.endpoint === "explode" || params.endpoint === "filter") {
      if (!params.groupBy || params.groupBy.length === 0) {
        throw new PartnerizeError(
          `Analytics '${params.endpoint}' endpoint requires at least one groupBy dimension.`,
          { category: "USAGE", code: "MISSING_GROUP_BY" }
        );
      }
      body.group_by = params.groupBy;
      if (params.orderBy?.length) body.order_by = params.orderBy;
      if (params.top !== undefined) body.top = params.top;
      if (params.includeTotalRowCount !== undefined) {
        body.include_total_row_count = params.includeTotalRowCount;
      }
    }

    if (params.endpoint === "count" || params.endpoint === "explode") {
      if (params.comparisonDateTimeRanges?.length) {
        body.comparison_date_time_ranges = params.comparisonDateTimeRanges.map((r) => ({
          start: normalizeAnalyticsTimestamp(r.start, "start"),
          end: normalizeAnalyticsTimestamp(r.end, "end"),
          ...(r.field ? { field: r.field } : {}),
        }));
        if (params.includeComparisonPercentageChange !== undefined) {
          body.include_comparison_percentage_change = params.includeComparisonPercentageChange;
        }
      }
    }

    if (params.filterBy?.length) {
      body.filter_by = params.filterBy.map((f) => ({
        field: f.field,
        value: f.value,
        operator: f.operator ?? "EQUALS",
        ...(f.not !== undefined ? { not: f.not } : {}),
      }));
    }

    if (
      params.endpoint === "timeseries" ||
      (params.endpoint === "explode" && (params.intervalPeriod || params.groupBy?.includes("date_time")))
    ) {
      body.interval = {
        period: params.intervalPeriod ?? "P1D",
        field: params.intervalField ?? "date_time",
      };
    }

    if (params.endpoint === "timeseries" && params.zerofill !== undefined) {
      body.zerofill = params.zerofill;
    }

    if (params.dataSource === "conversions" && params.outputCurrency) {
      body.output_currency = params.outputCurrency.toUpperCase();
    }

    if (params.timezone) {
      body.timezone = params.timezone;
    }

    const estimatedTokenCost = estimateAnalyticsTokenCost(
      params.endpoint,
      params.dateTimeRanges,
      params.comparisonDateTimeRanges
    );

    const cacheKey = this.buildCacheKey("post", path, body);
    if (!params.refresh) {
      const hit = this.store.getCached<Record<string, unknown>>(cacheKey);
      if (hit) return { fromCache: true, ...hit.payload };
    }

    const res = await this.requestRaw({
      method: "POST",
      path,
      body,
      isAnalytics: true,
      estimatedTokenCost,
    });

    const envelope = (res.data as { data?: unknown }) ?? {};
    const totalRowCount = parseIntHeader(res.headers, "x-total-row-count");
    const approxHeader = res.headers.get("x-approximate-metrics");
    const approximateMetrics = approxHeader
      ? approxHeader.split(",").map((s) => s.trim()).filter(Boolean)
      : [];

    const resultPayload = {
      dataSource: params.dataSource,
      endpoint: params.endpoint,
      estimatedTokenCost,
      outputCurrency: params.dataSource === "conversions" ? (params.outputCurrency ?? "USD") : null,
      totalRowCount,
      approximateMetrics,
      data: envelope.data ?? res.data,
    };

    this.store.setCached(cacheKey, path, resultPayload, 10 * 60 * 1000);
    return { fromCache: false, ...resultPayload };
  }

  // -------------------------------------------------------------------------
  // 5. V1 CURSOR-PAGINATED REPORTING, CSV EXPORTS & DISPUTE CANDIDATE SCANNER
  // -------------------------------------------------------------------------

  async getConversionsReport(params: {
    publisherId: string;
    startDate?: string;
    endDate?: string;
    statuses?: ReadonlyArray<"approved" | "pending" | "rejected">;
    currencies?: ReadonlyArray<string>;
    campaignIds?: ReadonlyArray<string>;
    pubrefs?: ReadonlyArray<string>;
    products?: ReadonlyArray<string>;
    dateType?: "conversion_time" | "last_modified" | "approved_at";
    timezone?: string;
    includePaymentInfo?: boolean;
    cursorId?: string;
    limit?: number;
    offset?: number;
    refresh?: boolean;
  }) {
    const query = new URLSearchParams({
      start_date: params.startDate?.trim() || defaultStartDateUtc(30),
    });

    if (params.endDate) query.set("end_date", params.endDate.trim());
    if (params.dateType && params.dateType !== "conversion_time") {
      query.set("date_type", params.dateType);
    }
    if (params.timezone) query.set("timezone", params.timezone);
    if (params.includePaymentInfo) query.set("include_payment_info", "true");

    for (const st of params.statuses ?? []) query.append("statuses[]", st);
    for (const cur of params.currencies ?? []) query.append("currency[]", cur.toUpperCase());
    for (const cid of params.campaignIds ?? []) query.append("multipivot[campaign][]", cid);
    for (const pr of params.pubrefs ?? []) query.append("multipivot[publisher_reference][]", pr);
    for (const prod of params.products ?? []) query.append("multipivot[product][]", prod);

    query.set("limit", String(Math.min(300, params.limit ?? 100)));
    if (params.cursorId) {
      query.set("cursor_id", params.cursorId);
    } else if (params.offset !== undefined) {
      query.set("offset", String(params.offset));
    }

    const path = `/reporting/report_publisher/publisher/${encodeURIComponent(params.publisherId)}/conversion.json`;
    const { fromCache, data } = await this.cachedGet<Record<string, unknown>>({
      path,
      query,
      refresh: params.refresh,
      ttlMs: 5 * 60 * 1000,
    });

    const rawConversions = Array.isArray(data.conversions) ? data.conversions : [];
    const perCurrency = new Map<
      string,
      { commissions: Array<string | number>; sales: Array<string | number>; count: number }
    >();

    const conversions = rawConversions.map((entry) => {
      const wrapper = entry as Record<string, unknown>;
      const conv = (wrapper.conversion_data as Record<string, unknown> | undefined) ?? wrapper;
      const valObj = conv.conversion_value as Record<string, unknown> | undefined;
      const rawItems = Array.isArray(conv.conversion_items) ? conv.conversion_items : [];

      const currencyKey =
        typeof conv.currency === "string" && conv.currency.trim().length > 0
          ? conv.currency.trim().toUpperCase()
          : "UNKNOWN";

      let bucket = perCurrency.get(currencyKey);
      if (!bucket) {
        bucket = { commissions: [], sales: [], count: 0 };
        perCurrency.set(currencyKey, bucket);
      }
      bucket.count++;

      const commVal = valObj?.publisher_commission ?? conv.publisher_commission;
      const saleVal = valObj?.value ?? conv.value;
      if (typeof commVal === "string" || typeof commVal === "number") bucket.commissions.push(commVal);
      if (typeof saleVal === "string" || typeof saleVal === "number") bucket.sales.push(saleVal);

      const items = rawItems.map((it) => {
        const rec = it as Record<string, unknown>;
        return {
          conversionItemId: rec.conversion_item_id ?? null,
          sku: rec.sku ?? null,
          category: rec.category ?? null,
          itemValue: rec.item_value ?? null,
          itemPublisherCommission: rec.item_publisher_commission ?? null,
          itemStatus: rec.item_status ?? null,
          rejectReason: rec.reject_reason ?? null,
          payable: rec.payable ?? null,
          voucherCodes: rec.voucher_codes ?? [],
        };
      });

      const rejectReasons = items
        .map((i) => i.rejectReason)
        .filter((r): r is string => typeof r === "string" && r.length > 0);

      return {
        conversionId: conv.conversion_id ?? null,
        campaignId: conv.campaign_id ?? null,
        campaignTitle: conv.campaign_title ?? null,
        conversionTime: conv.conversion_time ?? null,
        lastModified: conv.last_modified ?? null,
        conversionReference: conv.conversion_reference ?? null,
        pubref: conv.publisher_reference ?? null,
        adref: conv.advertiser_reference ?? null,
        customerType: conv.customer_type ?? null,
        status: valObj?.conversion_status ?? null,
        currency: conv.currency ?? null,
        saleValue: saleVal ?? null,
        publisherCommission: commVal ?? null,
        wasDisputed: Boolean(conv.was_disputed),
        rejectReasons,
        country: conv.country ?? null,
        clickref: conv.clickref ?? null,
        items,
      };
    });

    const batchSumByCurrency: Record<string, CurrencyBatchSummary> = {};
    for (const [currencyKey, bucket] of perCurrency.entries()) {
      batchSumByCurrency[currencyKey] = {
        publisherCommission: sumMoneyValues(bucket.commissions),
        saleValue: sumMoneyValues(bucket.sales),
        count: bucket.count,
      };
    }

    const currencyKeys = Object.keys(batchSumByCurrency);
    const mixedCurrencies = currencyKeys.length > 1;
    const batchSum =
      currencyKeys.length === 0
        ? { currency: null, publisherCommission: "0.00", saleValue: "0.00" }
        : currencyKeys.length === 1
          ? {
              currency: currencyKeys[0]!,
              publisherCommission: batchSumByCurrency[currencyKeys[0]!]!.publisherCommission,
              saleValue: batchSumByCurrency[currencyKeys[0]!]!.saleValue,
            }
          : null;

    const hypermedia = data.hypermedia as { pagination?: { next_page?: string | null } } | undefined;
    const directCursor =
      typeof data.cursor_id === "string" || typeof data.cursor_id === "number"
        ? String(data.cursor_id)
        : null;
    const nextCursorId = directCursor ?? extractCursorFromNextPage(hypermedia?.pagination?.next_page);

    return {
      publisherId: params.publisherId,
      fromCache,
      count: typeof data.count === "number" ? data.count : conversions.length,
      nextCursorId,
      mixedCurrencies,
      totalsByCurrency: {
        conversionCount: data.total_conversion_count ?? null,
        publisherCommission: data.total_publisher_commission ?? null,
        orderValue: data.total_value ?? null,
      },
      batchSumByCurrency,
      batchSum,
      conversions,
    };
  }

  /**
   * Exports item-level conversions CSV (/reporting/export/export/conversion_item.csv),
   * exposing travel metadata (meta_item_cabin_code, meta_item_origin, meta_item_dest,
   * meta_item_departure_date, meta_item_return_date, voucher_codes) unavailable in summaries.
   */
  async exportConversionItemsCsv(params: {
    publisherId: string;
    startDate?: string;
    endDate?: string;
    dateType?: "standard" | "approved_at";
    currencies?: ReadonlyArray<string>;
    conversionId?: string;
    conversionReference?: string;
    timezone?: string;
    includePaymentInfo?: boolean;
    limit?: number;
    encoding?: "UTF-8" | "UTF-16";
    delimiter?: "comma" | "tab" | "pipe";
    parseRows?: boolean;
  }) {
    const query = new URLSearchParams({
      publisher_id: params.publisherId,
      start_date: params.startDate?.trim() || defaultStartDateUtc(30),
      end_date: params.endDate?.trim() || new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
    if (params.dateType) query.set("date_type", params.dateType);
    for (const cur of params.currencies ?? []) query.append("currency[]", cur.toUpperCase());
    if (params.conversionId) query.set("conversion_id", params.conversionId);
    if (params.conversionReference) query.set("conversion_reference", params.conversionReference);
    if (params.timezone) query.set("timezone", params.timezone);
    if (params.includePaymentInfo) query.set("include_payment_info", "true");
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.encoding) query.set("encoding", params.encoding);
    if (params.delimiter) query.set("delimiter", params.delimiter);

    const res = await this.requestRaw({
      method: "GET",
      path: "/reporting/export/export/conversion_item.csv",
      query,
      expectText: true,
    });

    const csv = String(res.data);
    const delimChar =
      params.delimiter === "tab" ? "\t" : params.delimiter === "pipe" ? "|" : ",";
    const rows = params.parseRows !== false ? parseCsvRows(csv, delimChar) : undefined;

    return {
      publisherId: params.publisherId,
      rowCount: rows ? rows.length : Math.max(0, csv.trim().split(/\r?\n/).length - 1),
      ...(rows ? { rows } : { csv }),
    };
  }

  async getClicksReport(params: {
    publisherId: string;
    startDate?: string;
    endDate?: string;
    campaignIds?: ReadonlyArray<string>;
    pubrefs?: ReadonlyArray<string>;
    offset?: number;
    refresh?: boolean;
  }) {
    const query = new URLSearchParams({
      start_date: params.startDate?.trim() || defaultStartDateUtc(7),
    });
    if (params.endDate) query.set("end_date", params.endDate.trim());
    for (const cid of params.campaignIds ?? []) query.append("multipivot[campaign][]", cid);
    for (const pr of params.pubrefs ?? []) query.append("multipivot[publisher_reference][]", pr);
    if (params.offset !== undefined) query.set("offset", String(params.offset));

    const path = `/reporting/report_publisher/publisher/${encodeURIComponent(params.publisherId)}/click.json`;
    return this.cachedGet<Record<string, unknown>>({
      path,
      query,
      refresh: params.refresh,
      ttlMs: 5 * 60 * 1000,
    });
  }

  /**
   * Paginates across rejected conversions (following nextCursorId up to maxPages),
   * filters out already-disputed and non-TQ campaigns, recovers zeroed order-level
   * commissions via item commissions or default campaign commission rate/value,
   * and emits ready-to-submit Transaction Query payloads.
   */
  async scanRejectedDisputeCandidates(params: {
    publisherId: string;
    startDate?: string;
    endDate?: string;
    currencies?: ReadonlyArray<string>;
    minCommissionValue?: number;
    maxPages?: number;
    refresh?: boolean;
  }) {
    const startDate = params.startDate ?? defaultStartDateUtc(30);
    const maxPages = Math.max(1, Math.min(50, params.maxPages ?? 20));

    const [participations, v1Campaigns] = await Promise.all([
      this.listParticipationsV3({
        publisherId: params.publisherId,
        statuses: ["a"],
        campaignStatuses: ["a", "r"],
        refresh: params.refresh,
      }),
      this.listCampaignsV1({
        publisherId: params.publisherId,
        status: "a",
        refresh: params.refresh,
      }),
    ]);

    const allRejected: Awaited<ReturnType<PartnerizeClient["getConversionsReport"]>>["conversions"] = [];
    const seenCursors = new Set<string>();
    let cursorId: string | undefined;
    let pagesScanned = 0;
    let truncated = false;

    for (let page = 0; page < maxPages; page++) {
      const report = await this.getConversionsReport({
        publisherId: params.publisherId,
        startDate,
        endDate: params.endDate,
        statuses: ["rejected"],
        currencies: params.currencies,
        cursorId,
        limit: 300,
        refresh: params.refresh,
      });
      pagesScanned++;
      allRejected.push(...report.conversions);

      if (!report.nextCursorId || seenCursors.has(report.nextCursorId) || report.conversions.length === 0) {
        break;
      }
      if (page === maxPages - 1) {
        truncated = true;
        break;
      }
      seenCursors.add(report.nextCursorId);
      cursorId = report.nextCursorId;
    }

    const camrefByCampaign = new Map<string, string>();
    for (const p of participations.participations) {
      if (typeof p.campaignId === "string" && typeof p.camref === "string") {
        camrefByCampaign.set(p.campaignId, p.camref);
      }
    }

    const tqEnabledByCampaign = new Map<string, boolean>();
    const defaultRateByCampaign = new Map<string, number>();
    const defaultFlatValueByCampaign = new Map<string, number>();
    for (const c of v1Campaigns.campaigns) {
      if (typeof c.campaignId === "string") {
        tqEnabledByCampaign.set(c.campaignId, c.tqEnabled !== "n");
        const rate = parseNumericMoney(c.defaultCommissionRate);
        if (rate > 0) defaultRateByCampaign.set(c.campaignId, rate);
        const flatVal = parseNumericMoney(c.defaultCommissionValue);
        if (flatVal > 0) defaultFlatValueByCampaign.set(c.campaignId, flatVal);
      }
    }

    const minComm = params.minCommissionValue ?? 0;
    const observedCurrencies = new Set<string>();
    const candidates = [];

    for (const conv of allRejected) {
      if (typeof conv.currency === "string" && conv.currency.trim()) {
        observedCurrencies.add(conv.currency.trim().toUpperCase());
      }
      if (conv.wasDisputed) continue;

      const campId = typeof conv.campaignId === "string" ? conv.campaignId : "";
      const tqAllowed = tqEnabledByCampaign.get(campId) ?? true;
      if (!tqAllowed) continue;

      // Determine effective lost commission (brands often zero out order-level publisher_commission on reject).
      let effectiveComm = parseNumericMoney(conv.publisherCommission);
      let commissionSource:
        | "order"
        | "items"
        | "estimated_from_default_rate"
        | "estimated_from_default_value"
        | "none" = effectiveComm > 0 ? "order" : "none";

      if (effectiveComm <= 0) {
        const itemCommSum = conv.items.reduce(
          (acc, it) => acc + parseNumericMoney(it.itemPublisherCommission),
          0
        );
        if (itemCommSum > 0) {
          effectiveComm = Math.round(itemCommSum * 100) / 100;
          commissionSource = "items";
        } else {
          const saleVal = parseNumericMoney(conv.saleValue);
          const defaultRate = defaultRateByCampaign.get(campId);
          const defaultFlat = defaultFlatValueByCampaign.get(campId);
          if (saleVal > 0 && defaultRate && defaultRate > 0) {
            effectiveComm = Math.round(saleVal * (defaultRate / 100) * 100) / 100;
            commissionSource = "estimated_from_default_rate";
          } else if (defaultFlat && defaultFlat > 0) {
            effectiveComm = Math.round(defaultFlat * 100) / 100;
            commissionSource = "estimated_from_default_value";
          }
        }
      }

      if (effectiveComm < minComm) continue;

      const camref = camrefByCampaign.get(campId) ?? null;
      const numericSale = parseNumericMoney(conv.saleValue);

      candidates.push({
        conversionId: conv.conversionId,
        campaignId: campId,
        campaignTitle: conv.campaignTitle,
        camref,
        conversionReference: conv.conversionReference,
        conversionTime: conv.conversionTime,
        currency: conv.currency,
        saleValue: conv.saleValue,
        reportedCommission: conv.publisherCommission,
        lostCommission: effectiveComm,
        commissionSource,
        pubref: conv.pubref,
        rejectReasons: conv.rejectReasons,
        readyTqPayload:
          camref && typeof conv.conversionReference === "string"
            ? {
                camref,
                transactionQueryType: "declined" as const,
                conversionReference: conv.conversionReference,
                conversionDateTime:
                  typeof conv.conversionTime === "string" ? conv.conversionTime : undefined,
                conversionValue: numericSale > 0 ? numericSale : undefined,
                conversionCurrency:
                  typeof conv.currency === "string" ? conv.currency : undefined,
                expectedCommission: effectiveComm > 0 ? effectiveComm : undefined,
                publisherReference:
                  typeof conv.pubref === "string" && conv.pubref ? conv.pubref : undefined,
              }
            : null,
      });
    }

    const currencyWarning =
      minComm > 0 && (!params.currencies || params.currencies.length === 0) && observedCurrencies.size > 1
        ? `minCommissionValue=${minComm} was applied across mixed currencies (${Array.from(observedCurrencies).join(", ")}). Pass currencies[] for currency-exact thresholding.`
        : undefined;

    return {
      publisherId: params.publisherId,
      pagesScanned,
      truncated,
      currenciesObserved: Array.from(observedCurrencies),
      ...(currencyWarning ? { currencyWarning } : {}),
      scannedRejectedCount: allRejected.length,
      actionableCandidateCount: candidates.length,
      candidates,
    };
  }

  // -------------------------------------------------------------------------
  // 6. PAYMENTS, SELF-BILLING & TRANSACTION QUERIES (Read / Write)
  // -------------------------------------------------------------------------

  async getFinancialSnapshot(params: { publisherId: string; refresh?: boolean }) {
    const id = encodeURIComponent(params.publisherId);
    const [summaryRes, availRes, payableRes] = await Promise.all([
      this.cachedGet<Record<string, unknown>>({
        path: `/user/publisher/${id}/payment/summary`,
        refresh: params.refresh,
        ttlMs: 5 * 60 * 1000,
      }),
      this.cachedGet<Record<string, unknown>>({
        path: `/user/publisher/${id}/available_commission`,
        refresh: params.refresh,
        ttlMs: 5 * 60 * 1000,
      }),
      this.cachedGet<Record<string, unknown>>({
        path: `/reporting/report_publisher/publisher/${id}/payable`,
        refresh: params.refresh,
        ttlMs: 5 * 60 * 1000,
      }),
    ]);

    return {
      publisherId: params.publisherId,
      fromCache: summaryRes.fromCache && availRes.fromCache && payableRes.fromCache,
      paymentSummary: summaryRes.data,
      availableCommissions: availRes.data,
      payableAggregation: payableRes.data,
    };
  }

  async listSelfbills(params: {
    publisherId: string;
    selfbillId?: string;
    startDate?: string;
    endDate?: string;
    status?: string;
    currency?: string;
    refresh?: boolean;
  }) {
    const id = encodeURIComponent(params.publisherId);
    if (params.selfbillId) {
      return this.cachedGet<Record<string, unknown>>({
        path: `/user/publisher/${id}/selfbill/${encodeURIComponent(params.selfbillId)}`,
        refresh: params.refresh,
      });
    }

    const query = new URLSearchParams();
    if (params.startDate) query.set("start_date", params.startDate);
    if (params.endDate) query.set("end_date", params.endDate);
    if (params.status) query.set("status", params.status);
    if (params.currency) query.set("currency", params.currency);

    return this.cachedGet<Record<string, unknown>>({
      path: `/user/publisher/${id}/selfbill`,
      query,
      refresh: params.refresh,
    });
  }

  async listTransactionQueries(params: {
    publisherId: string;
    currentState?: "pending" | "approved" | "rejected";
    transactionQueryType?: TransactionQueryType;
    conversionReference?: string;
    campaignId?: string;
    textDate?: string;
    sortColumn?: string;
    orderBy?: "ASC" | "DESC";
    refresh?: boolean;
  }) {
    const query = new URLSearchParams();
    if (params.currentState) query.set("current_state", params.currentState);
    if (params.transactionQueryType) query.set("transaction_query_type", params.transactionQueryType);
    if (params.conversionReference) query.set("conversion_reference", params.conversionReference);
    if (params.campaignId) query.set("campaign_id", params.campaignId);
    if (params.textDate) query.set("text_date", params.textDate);
    if (params.sortColumn) query.set("sort_column", params.sortColumn);
    if (params.orderBy) query.set("order_by", params.orderBy);

    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/tq`;
    return this.cachedGet<Record<string, unknown>>({
      path,
      query,
      refresh: params.refresh,
      ttlMs: 5 * 60 * 1000,
    });
  }

  async createTransactionQueries(params: {
    publisherId: string;
    queries: ReadonlyArray<TransactionQueryCreateItem>;
    dryRun?: boolean;
  }) {
    if (!params.queries.length) {
      throw new PartnerizeError("Provide at least one transaction query item.", {
        category: "USAGE",
        code: "EMPTY_TQ_BATCH",
      });
    }

    // Enforce shared Zod validation across CLI, MCP, and library callers.
    const validated = params.queries.map((q) => TqItemSchema.parse(q));

    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/tq/create`;
    const serialized = validated.map((q) => ({
      camref: q.camref,
      transaction_query_type: q.transactionQueryType,
      conversion_reference: q.conversionReference,
      ...(q.conversionDateTime ? { conversion_date_time: q.conversionDateTime } : {}),
      ...(q.conversionValue !== undefined ? { conversion_value: q.conversionValue } : {}),
      ...(q.conversionCurrency ? { conversion_currency: q.conversionCurrency } : {}),
      ...(q.expectedCommission !== undefined ? { expected_commission: q.expectedCommission } : {}),
      ...(q.publisherReference ? { publisher_reference: q.publisherReference } : {}),
      ...(q.notes ? { notes: q.notes } : {}),
    }));

    return this.executeMutation<Record<string, unknown>>({
      operation: "create_transaction_queries",
      method: "POST",
      path,
      publisherId: params.publisherId,
      body: { transaction_queries: serialized },
      dryRun: params.dryRun,
      invalidatePrefixes: [`get:/user/publisher/${encodeURIComponent(params.publisherId)}/tq`],
    });
  }

  async deleteTransactionQuery(params: {
    publisherId: string;
    transactionQueryId: string;
    dryRun?: boolean;
    confirm?: boolean;
  }) {
    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/tq/${encodeURIComponent(params.transactionQueryId)}/delete`;
    return this.executeMutation<Record<string, unknown>>({
      operation: "delete_transaction_query",
      method: "POST",
      path,
      publisherId: params.publisherId,
      body: {},
      dryRun: params.dryRun,
      destructive: true,
      confirmed: params.confirm,
      invalidatePrefixes: [`get:/user/publisher/${encodeURIComponent(params.publisherId)}/tq`],
    });
  }

  /**
   * Retrieves v1 background job status (/job/{jobID}).
   * When includeOutput=true and status === "complete", safely follows same-origin
   * job.hypermedia.response (or job.response) to return per-row batch results.
   */
  async getJobV1(jobId: string, options?: { includeOutput?: boolean }) {
    const res = await this.requestRaw({
      method: "GET",
      path: `/job/${encodeURIComponent(jobId)}`,
    });
    const payload = res.data as Record<string, unknown>;

    if (!options?.includeOutput) {
      return payload;
    }

    const jobObj = (payload.job as Record<string, unknown> | undefined) ?? payload;
    const status = typeof jobObj.status === "string" ? jobObj.status.toLowerCase() : null;
    const hypermedia = jobObj.hypermedia as Record<string, unknown> | undefined;
    const responseHref =
      (typeof hypermedia?.response === "string" ? hypermedia.response : null) ??
      (typeof jobObj.response === "string" ? jobObj.response : null);

    if (status !== "complete" || !responseHref) {
      return { ...payload, output: null };
    }

    const cfg = getRuntimeConfig();
    const safePath = resolveSameOriginJobPath(responseHref, cfg.baseUrl);
    const outRes = await this.requestRaw({
      method: "GET",
      path: safePath,
      expectText: true,
    });

    const rawText = String(outRes.data);
    let parsedOutput: unknown = rawText;
    const contentType = outRes.headers.get("content-type") ?? "";
    if (contentType.includes("json") || safePath.endsWith(".json")) {
      try {
        parsedOutput = JSON.parse(rawText);
      } catch {
        parsedOutput = rawText;
      }
    }

    return {
      ...payload,
      outputPath: safePath,
      output: parsedOutput,
    };
  }

  // -------------------------------------------------------------------------
  // 7. TRACKING LINKS (v2), PARTNER WEBSITES (v1) & PARTNERIZE TAGS (v3)
  // -------------------------------------------------------------------------

  async listTrackingLinks(params: {
    publisherId: string;
    linkId?: string;
    limit?: number;
    offset?: number;
    refresh?: boolean;
  }) {
    const base = `/v2/publishers/${encodeURIComponent(params.publisherId)}/links`;
    if (params.linkId) {
      return this.cachedGet<Record<string, unknown>>({
        path: `${base}/${encodeURIComponent(params.linkId)}`,
        refresh: params.refresh,
      });
    }

    const query = new URLSearchParams({
      limit: String(params.limit ?? 50),
      offset: String(params.offset ?? 0),
    });
    return this.cachedGet<Record<string, unknown>>({ path: base, query, refresh: params.refresh });
  }

  async createTrackingLink(params: {
    publisherId: string;
    campaignId: string;
    destinationUrl?: string;
    description?: string;
    params?: TrackingLinkParam[];
    active?: boolean;
    dryRun?: boolean;
  }) {
    const path = `/v2/publishers/${encodeURIComponent(params.publisherId)}/links`;
    const body: Record<string, unknown> = {
      campaign_id: params.campaignId,
      active: params.active ?? true,
    };
    if (params.destinationUrl) body.destination_url = params.destinationUrl;
    if (params.description !== undefined) body.description = params.description;
    if (params.params && params.params.length > 0) body.params = params.params;

    return this.executeMutation<Record<string, unknown>>({
      operation: "create_tracking_link",
      method: "POST",
      path,
      publisherId: params.publisherId,
      body,
      dryRun: params.dryRun,
      invalidatePrefixes: [`get:${path}`],
    });
  }

  async updateTrackingLink(params: {
    publisherId: string;
    linkId: string;
    campaignId?: string;
    destinationUrl?: string;
    description?: string;
    params?: TrackingLinkParam[];
    active?: boolean;
    dryRun?: boolean;
  }) {
    const base = `/v2/publishers/${encodeURIComponent(params.publisherId)}/links`;
    const path = `${base}/${encodeURIComponent(params.linkId)}`;
    const body: Record<string, unknown> = {};
    if (params.campaignId !== undefined) body.campaign_id = params.campaignId;
    if (params.destinationUrl !== undefined) body.destination_url = params.destinationUrl;
    if (params.description !== undefined) body.description = params.description;
    if (params.params !== undefined) body.params = params.params;
    if (params.active !== undefined) body.active = params.active;

    if (Object.keys(body).length === 0) {
      throw new PartnerizeError(
        "updateTrackingLink requires at least one field to update (campaignId, destinationUrl, description, params, or active).",
        { category: "USAGE", code: "EMPTY_PATCH_BODY" }
      );
    }

    return this.executeMutation<Record<string, unknown>>({
      operation: "update_tracking_link",
      method: "PATCH",
      path,
      publisherId: params.publisherId,
      body,
      dryRun: params.dryRun,
      invalidatePrefixes: [`get:${base}`],
    });
  }

  async validatePartnerWebsite(websiteUrl: string) {
    const res = await this.requestRaw({
      method: "POST",
      path: "/user/publisher/website/validate",
      body: { website_url: websiteUrl },
    });
    return { valid: res.status === 200, websiteUrl, response: res.data };
  }

  async listPartnerWebsites(params: {
    publisherId: string;
    websiteId?: string;
    refresh?: boolean;
  }) {
    const base = `/user/publisher/${encodeURIComponent(params.publisherId)}/website`;
    const path = params.websiteId ? `${base}/${encodeURIComponent(params.websiteId)}` : base;
    return this.cachedGet<Record<string, unknown>>({ path, refresh: params.refresh });
  }

  async mutatePartnerWebsites(params: {
    publisherId: string;
    action: "create" | "update" | "delete";
    websites?: ReadonlyArray<PartnerWebsitePayload>;
    deleteWebsiteId?: string;
    dryRun?: boolean;
    confirm?: boolean;
  }) {
    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/website`;

    if (params.action === "delete") {
      if (!params.deleteWebsiteId) {
        throw new PartnerizeError("deleteWebsiteId is required to delete a website.", {
          category: "USAGE",
          code: "MISSING_WEBSITE_ID",
        });
      }
      return this.executeMutation<Record<string, unknown>>({
        operation: "delete_partner_website",
        method: "DELETE",
        path,
        publisherId: params.publisherId,
        body: { website_id: params.deleteWebsiteId },
        dryRun: params.dryRun,
        destructive: true,
        confirmed: params.confirm,
        invalidatePrefixes: [`get:${path}`],
      });
    }

    if (!params.websites?.length) {
      throw new PartnerizeError("Provide at least one website object in websites[].", {
        category: "USAGE",
        code: "EMPTY_WEBSITES",
      });
    }

    let finalWebsites: PartnerWebsitePayload[] = [...params.websites];

    if (params.action === "create") {
      finalWebsites = finalWebsites.map((w) => {
        if (!w.website_url) {
          throw new PartnerizeError("website_url is required when creating a Partner Website.", {
            category: "USAGE",
            code: "MISSING_WEBSITE_URL",
          });
        }
        return {
          ...w,
          publisher_id: w.publisher_id ?? params.publisherId,
          active: w.active ?? "y",
        };
      });
    } else {
      // PUT /website replaces website fields — fetch-then-merge existing metadata so partial
      // updates never wipe website_country, website_type, website_vertical, or description.
      for (const w of finalWebsites) {
        if (!w.website_id) {
          throw new PartnerizeError("website_id is required when updating a Partner Website.", {
            category: "USAGE",
            code: "MISSING_WEBSITE_ID",
          });
        }
      }

      const existingMap = new Map<string, Record<string, unknown>>();
      try {
        const existingRes = await this.listPartnerWebsites({
          publisherId: params.publisherId,
          refresh: true,
        });
        const rawList = Array.isArray(existingRes.data.websites) ? existingRes.data.websites : [];
        for (const entry of rawList) {
          const rec = ((entry as Record<string, unknown>).website ?? entry) as Record<string, unknown>;
          const wid = typeof rec.website_id === "string" ? rec.website_id : null;
          if (wid) existingMap.set(wid, rec);
        }
      } catch (err) {
        // On dryRun without live network, fall back gracefully if no existing record could be fetched
        if (!params.dryRun) throw err;
      }

      finalWebsites = finalWebsites.map((patch) => {
        const current = patch.website_id ? existingMap.get(patch.website_id) : undefined;
        if (!current) {
          if (!patch.website_url) {
            throw new PartnerizeError(
              `website_url is required for update of website_id '${patch.website_id}' (not found in existing websites).`,
              { category: "USAGE", code: "MISSING_WEBSITE_URL" }
            );
          }
          return {
            ...patch,
            publisher_id: patch.publisher_id ?? params.publisherId,
          };
        }
        const merged: PartnerWebsitePayload = {
          publisher_id: patch.publisher_id ?? params.publisherId,
          website_id: patch.website_id,
          website_url: patch.website_url ?? (typeof current.website_url === "string" ? current.website_url : undefined),
          ...(current.website_name !== undefined ? { website_name: current.website_name as string | null } : {}),
          ...(typeof current.description === "string" ? { description: current.description } : {}),
          ...(typeof current.website_country === "string" ? { website_country: current.website_country } : {}),
          ...(typeof current.website_type === "number" ? { website_type: current.website_type } : {}),
          ...(typeof current.website_vertical === "number" ? { website_vertical: current.website_vertical } : {}),
          ...(current.active === "y" || current.active === "n" ? { active: current.active } : {}),
          ...(current.primary === "y" || current.primary === "n" ? { primary: current.primary } : {}),
        };
        for (const [k, v] of Object.entries(patch)) {
          if (v !== undefined) {
            (merged as Record<string, unknown>)[k] = v;
          }
        }
        return merged;
      });
    }

    return this.executeMutation<Record<string, unknown>>({
      operation: `${params.action}_partner_websites`,
      method: params.action === "create" ? "POST" : "PUT",
      path,
      publisherId: params.publisherId,
      body: { websites: finalWebsites },
      dryRun: params.dryRun,
      invalidatePrefixes: [`get:${path}`],
    });
  }

  private extractWebsiteRecords(
    payload: Record<string, unknown>
  ): Array<{ websiteId: string | null; websiteUrl: string; active: string | null }> {
    const rawList = Array.isArray(payload.websites) ? payload.websites : [];
    const results: Array<{ websiteId: string | null; websiteUrl: string; active: string | null }> = [];
    for (const entry of rawList) {
      const rec = ((entry as Record<string, unknown>).website ?? entry) as Record<string, unknown>;
      if (typeof rec.website_url !== "string" || !rec.website_url.trim()) continue;
      results.push({
        websiteId: typeof rec.website_id === "string" ? rec.website_id : null,
        websiteUrl: rec.website_url.trim(),
        active: typeof rec.active === "string" ? rec.active : null,
      });
    }
    return results;
  }

  /**
   * Syncs live active Partnerize websites into the local site registry
   * (PARTNERIZE_SITES_FILE if configured for zero-restart MCP hot-reload, or .env PARTNERIZE_SITES_JSON).
   */
  async syncLocalSitesRegistry(params: {
    publisherId: string;
    aliasOverrides?: Record<string, SiteAliasOverride>;
    targetFile?: string;
    envFile?: string;
    dryRun?: boolean;
    refresh?: boolean;
  }): Promise<SyncSitesSummary> {
    const listed = await this.listPartnerWebsites({
      publisherId: params.publisherId,
      refresh: params.refresh !== false,
    });
    const records = this.extractWebsiteRecords(listed.data);
    return syncSitesRegistryFromWebsites({
      publisherId: params.publisherId,
      websites: records,
      aliasOverrides: params.aliasOverrides,
      targetFile: params.targetFile,
      envFile: params.envFile,
      dryRun: params.dryRun,
    });
  }

  /**
   * Idempotent batch website onboarding:
   * 1. Deduplicates input domains and (by default) skips domains already in Partnerize.
   * 2. Optionally validates each new URL via POST /user/publisher/website/validate.
   * 3. Creates all remaining websites in one batch POST /user/publisher/{id}/website.
   * 4. Optionally syncs the updated portfolio into PARTNERIZE_SITES_FILE or .env.
   */
  async onboardPartnerWebsites(params: {
    publisherId: string;
    websites: ReadonlyArray<OnboardWebsiteInput>;
    validateFirst?: boolean;
    skipExisting?: boolean;
    syncSites?: boolean;
    targetSitesFile?: string;
    envFile?: string;
    dryRun?: boolean;
  }) {
    if (!params.websites.length) {
      throw new PartnerizeError("Provide at least one website to onboard.", {
        category: "USAGE",
        code: "EMPTY_WEBSITES",
      });
    }

    const skipExisting = params.skipExisting !== false;
    const existingDomains = new Set<string>();
    let existingRecords: Array<{ websiteId: string | null; websiteUrl: string; active: string | null }> = [];

    if (skipExisting || params.syncSites) {
      const listed = await this.listPartnerWebsites({
        publisherId: params.publisherId,
        refresh: true,
      });
      existingRecords = this.extractWebsiteRecords(listed.data);
      for (const rec of existingRecords) {
        try {
          existingDomains.add(normalizeDomainFromUrl(rec.websiteUrl));
        } catch {
          // Ignore malformed legacy URLs
        }
      }
    }

    const seenInputDomains = new Set<string>();
    const skippedExisting: Array<{ domain: string; websiteUrl: string }> = [];
    const skippedDuplicateInput: Array<{ domain: string; websiteUrl: string }> = [];
    const candidates: Array<{ domain: string; item: OnboardWebsiteInput }> = [];
    const aliasOverrides: Record<string, SiteAliasOverride> = {};

    for (const item of params.websites) {
      const domain = normalizeDomainFromUrl(item.websiteUrl);
      if (item.alias || item.pubrefPrefix) {
        aliasOverrides[domain] = {
          ...(item.alias ? { alias: item.alias } : {}),
          ...(item.pubrefPrefix ? { pubrefPrefix: item.pubrefPrefix } : {}),
        };
      }
      if (seenInputDomains.has(domain)) {
        skippedDuplicateInput.push({ domain, websiteUrl: item.websiteUrl });
        continue;
      }
      seenInputDomains.add(domain);
      if (skipExisting && existingDomains.has(domain)) {
        skippedExisting.push({ domain, websiteUrl: item.websiteUrl });
        continue;
      }
      candidates.push({ domain, item });
    }

    const validationFailed: Array<{ domain: string; websiteUrl: string; error: string }> = [];
    const toCreate: OnboardWebsiteInput[] = [];

    if (params.validateFirst) {
      for (const { domain, item } of candidates) {
        try {
          const check = await this.validatePartnerWebsite(item.websiteUrl);
          if (check.valid) {
            toCreate.push(item);
          } else {
            validationFailed.push({
              domain,
              websiteUrl: item.websiteUrl,
              error: "Website validation returned non-200 status.",
            });
          }
        } catch (err) {
          validationFailed.push({
            domain,
            websiteUrl: item.websiteUrl,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } else {
      for (const { item } of candidates) {
        toCreate.push(item);
      }
    }

    let mutation: MutationEnvelope<Record<string, unknown>> | null = null;
    if (toCreate.length > 0) {
      mutation = await this.mutatePartnerWebsites({
        publisherId: params.publisherId,
        action: "create",
        websites: toCreate.map((w) => ({
          publisher_id: params.publisherId,
          website_url: w.websiteUrl,
          ...(w.websiteName !== undefined ? { website_name: w.websiteName } : {}),
          ...(w.description !== undefined ? { description: w.description } : {}),
          ...(w.websiteCountry ? { website_country: w.websiteCountry.toUpperCase() } : {}),
          ...(w.websiteType !== undefined ? { website_type: w.websiteType } : {}),
          ...(w.websiteVertical !== undefined ? { website_vertical: w.websiteVertical } : {}),
          active: w.active ?? "y",
          ...(w.primary ? { primary: w.primary } : {}),
        })),
        dryRun: params.dryRun,
      });
    }

    let siteSync: SyncSitesSummary | null = null;
    if (params.syncSites) {
      if (params.dryRun) {
        const projectedRecords = [
          ...existingRecords,
          ...toCreate.map((w) => ({
            websiteId: null,
            websiteUrl: w.websiteUrl,
            active: w.active ?? "y",
          })),
        ];
        siteSync = syncSitesRegistryFromWebsites({
          publisherId: params.publisherId,
          websites: projectedRecords,
          aliasOverrides,
          targetFile: params.targetSitesFile,
          envFile: params.envFile,
          dryRun: true,
        });
      } else {
        siteSync = await this.syncLocalSitesRegistry({
          publisherId: params.publisherId,
          aliasOverrides,
          targetFile: params.targetSitesFile,
          envFile: params.envFile,
          dryRun: false,
          refresh: true,
        });
      }
    }

    return {
      publisherId: params.publisherId,
      dryRun: Boolean(params.dryRun),
      requestedCount: params.websites.length,
      createdCount: toCreate.length,
      skippedExistingCount: skippedExisting.length,
      skippedDuplicateInputCount: skippedDuplicateInput.length,
      validationFailedCount: validationFailed.length,
      skippedExisting,
      skippedDuplicateInput,
      validationFailed,
      mutation,
      siteSync,
    };
  }

  async listPartnerizeTags(params: {
    publisherId?: string;
    tagId?: string;
    withFeatures?: boolean;
    listCatalogFeatures?: boolean;
    refresh?: boolean;
  }) {
    if (params.listCatalogFeatures) {
      return this.cachedGet<Record<string, unknown>>({
        path: "/v3/partner/partnerize-tags/features",
        refresh: params.refresh,
      });
    }

    if (params.tagId) {
      const [tagRes, enabledRes] = await Promise.all([
        this.cachedGet<Record<string, unknown>>({
          path: `/v3/partner/partnerize-tags/${encodeURIComponent(params.tagId)}`,
          refresh: params.refresh,
        }),
        params.withFeatures !== false
          ? this.cachedGet<Record<string, unknown>>({
              path: `/v3/partner/partnerize-tags/${encodeURIComponent(params.tagId)}/features`,
              refresh: params.refresh,
            })
          : Promise.resolve({ fromCache: true, data: null }),
      ]);
      return {
        fromCache: tagRes.fromCache,
        data: { tag: tagRes.data, enabledFeatures: enabledRes.data },
      };
    }

    const query = new URLSearchParams();
    if (params.publisherId) query.set("partner_id", params.publisherId);
    if (params.withFeatures !== undefined) query.set("with_features", String(params.withFeatures));

    return this.cachedGet<Record<string, unknown>>({
      path: "/v3/partner/partnerize-tags",
      query,
      refresh: params.refresh,
    });
  }

  async mutatePartnerizeTag(params: {
    publisherId: string;
    action: "create_tag" | "update_tag" | "delete_tag" | "enable_feature" | "disable_feature";
    name?: string;
    active?: boolean;
    tagId?: string;
    featureName?: string;
    config?: Record<string, unknown>;
    dryRun?: boolean;
    confirm?: boolean;
  }) {
    const base = "/v3/partner/partnerize-tags";

    if (params.action === "create_tag") {
      if (!params.name) {
        throw new PartnerizeError("Tag name is required for create_tag.", {
          category: "USAGE",
          code: "MISSING_TAG_NAME",
        });
      }
      return this.executeMutation<Record<string, unknown>>({
        operation: "create_partnerize_tag",
        method: "POST",
        path: base,
        publisherId: params.publisherId,
        body: {
          name: params.name,
          scope: { partner: params.publisherId },
        },
        dryRun: params.dryRun,
        invalidatePrefixes: [`get:${base}`],
      });
    }

    if (!params.tagId) {
      throw new PartnerizeError(`tagId is required for '${params.action}'.`, {
        category: "USAGE",
        code: "MISSING_TAG_ID",
      });
    }
    const tagPath = `${base}/${encodeURIComponent(params.tagId)}`;

    if (params.action === "update_tag") {
      const body: Record<string, unknown> = {};
      if (params.name !== undefined) body.name = params.name;
      if (params.active !== undefined) body.active = params.active;
      if (Object.keys(body).length === 0) {
        throw new PartnerizeError(
          "update_tag requires at least one field to update (name or active).",
          { category: "USAGE", code: "EMPTY_PATCH_BODY" }
        );
      }
      return this.executeMutation<Record<string, unknown>>({
        operation: "update_partnerize_tag",
        method: "PATCH",
        path: tagPath,
        publisherId: params.publisherId,
        body,
        dryRun: params.dryRun,
        invalidatePrefixes: [`get:${base}`],
      });
    }

    if (params.action === "delete_tag") {
      return this.executeMutation<Record<string, unknown>>({
        operation: "delete_partnerize_tag",
        method: "DELETE",
        path: tagPath,
        publisherId: params.publisherId,
        dryRun: params.dryRun,
        destructive: true,
        confirmed: params.confirm,
        invalidatePrefixes: [`get:${base}`],
      });
    }

    if (!params.featureName) {
      throw new PartnerizeError(`featureName is required for '${params.action}'.`, {
        category: "USAGE",
        code: "MISSING_FEATURE_NAME",
      });
    }

    if (params.action === "enable_feature") {
      return this.executeMutation<Record<string, unknown>>({
        operation: "enable_partnerize_tag_feature",
        method: "POST",
        path: `${tagPath}/features`,
        publisherId: params.publisherId,
        body: {
          name: params.featureName,
          ...(params.config ? { config: params.config } : {}),
        },
        dryRun: params.dryRun,
        invalidatePrefixes: [`get:${base}`],
      });
    }

    return this.executeMutation<Record<string, unknown>>({
      operation: "disable_partnerize_tag_feature",
      method: "DELETE",
      path: `${tagPath}/features/${encodeURIComponent(params.featureName)}`,
      publisherId: params.publisherId,
      dryRun: params.dryRun,
      destructive: true,
      confirmed: params.confirm,
      invalidatePrefixes: [`get:${base}`],
    });
  }

  async getReferenceData(resource: ReferenceResource, refresh = false) {
    const path =
      resource === "website_types" ? "/reference/v1/website-types" : `/reference/${resource}`;
    return this.cachedGet<Record<string, unknown>>({
      path,
      refresh,
      ttlMs: REFERENCE_CACHE_TTL_MS,
    });
  }
}
