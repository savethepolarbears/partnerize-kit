import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { getRuntimeConfig } from "./config.js";
import { extractCamrefFromTrackingUrl } from "./deeplink.js";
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
  | "partnership_model";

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
  website_id?: string;
  website_url: string;
  website_name?: string | null;
  description?: string;
  website_country?: string;
  website_type?: number;
  website_vertical?: number;
  active?: "y" | "n";
  primary?: "y" | "n";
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

function extractCursorFromNextPage(nextPageUrl: unknown): string | null {
  if (typeof nextPageUrl !== "string" || !nextPageUrl) return null;
  const match = /[?&]cursor_id=([^&]+)/.exec(nextPageUrl);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
}

function sumMoneyValues(values: ReadonlyArray<string | number | null | undefined>): string {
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

function extractPartnerizeError(status: number, statusText: string, body: unknown): string {
  if (body && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    if (rec.error && typeof rec.error === "object") {
      const errObj = rec.error as Record<string, unknown>;
      const msg = typeof errObj.message === "string" ? errObj.message : statusText;
      const hints: string[] = [];

      if (Array.isArray(errObj.errors)) {
        for (const item of errObj.errors) {
          if (item && typeof item === "object") {
            const code = (item as Record<string, unknown>).code;
            if (typeof code === "string" && V3_ERROR_HINTS[code]) {
              hints.push(V3_ERROR_HINTS[code]!);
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
      const hintBlock = hints.length > 0 ? ` | Remediation: ${hints.join(" ")}` : "";

      return `Partnerize API HTTP ${status}: ${msg}${detailBlock}${hintBlock}`;
    }
  }
  return `Partnerize API HTTP ${status} (${statusText})`;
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
  }): Promise<{ status: number; headers: Headers; data: unknown }> {
    const cfg = getRuntimeConfig();
    const bucket = params.isAnalytics ? ANALYTICS_BUCKET : REST_BUCKET;
    const tps = params.isAnalytics ? cfg.analyticsTpsLimit : cfg.restTpsLimit;

    const qs = params.query && params.query.size > 0 ? `?${params.query.toString()}` : "";
    const url = `${cfg.baseUrl}${params.path}${qs}`;

    for (let attempt = 0; attempt < 3; attempt++) {
      await this.store.acquireRateLimitSlot(bucket, tps);

      const reqHeaders: Record<string, string> = {
        Authorization: cfg.basicAuthHeader,
        Accept: params.expectText ? "*/*" : "application/json",
        "Accept-Encoding": "gzip",
      };
      if (params.body !== undefined) {
        reqHeaders["Content-Type"] = "application/json";
      }

      const response = await this.fetchFn(url, {
        method: params.method,
        headers: reqHeaders,
        body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });

      const retryAfterSec =
        parseIntHeader(response.headers, "x-ratelimit-retry-after") ??
        parseIntHeader(response.headers, "retry-after");

      this.store.syncRateLimitHeaders(bucket, {
        limit: parseIntHeader(response.headers, "x-ratelimit-limit"),
        remaining: parseIntHeader(response.headers, "x-ratelimit-remaining"),
        resetSeconds: parseIntHeader(response.headers, "x-ratelimit-reset"),
        retryAfterSeconds: retryAfterSec,
      });

      if (response.status === 429 && attempt < 2) {
        const backoffMs =
          retryAfterSec && retryAfterSec > 0
            ? retryAfterSec * 1000
            : 2500 * (attempt + 1) + Math.floor(Math.random() * 500);
        await delay(backoffMs);
        continue;
      }

      const rawText = await response.text();

      if (response.status === 204 || rawText.trim().length === 0) {
        if (!response.ok) {
          throw new Error(`Partnerize API HTTP ${response.status} (${response.statusText})`);
        }
        return {
          status: response.status,
          headers: response.headers,
          data: { status: "ok", httpStatus: response.status },
        };
      }

      if (params.expectText) {
        if (!response.ok) {
          throw new Error(`Partnerize API HTTP ${response.status}: ${rawText.slice(0, 400)}`);
        }
        return { status: response.status, headers: response.headers, data: rawText };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error(
          `Partnerize API HTTP ${response.status}: Expected JSON from ${params.path}, received non-JSON body.`
        );
      }

      if (!response.ok) {
        throw new Error(extractPartnerizeError(response.status, response.statusText, parsed));
      }

      return { status: response.status, headers: response.headers, data: parsed };
    }

    throw new Error(`Partnerize API ${params.method} ${params.path} exhausted retry budget.`);
  }

  private async cachedGet<TResponse>(params: {
    path: string;
    query?: URLSearchParams;
    refresh?: boolean;
    ttlMs?: number;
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

    this.store.setCached(key, params.path, res.data, params.ttlMs ?? DEFAULT_READ_CACHE_TTL_MS);
    return { fromCache: false, data: res.data as TResponse };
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
      throw new Error(
        `Write blocked for '${params.operation}'. Set PARTNERIZE_ENABLE_WRITES=true in .env (or pass dryRun=true to preview).`
      );
    }

    if (params.destructive) {
      if (!cfg.destructiveAllowed) {
        throw new Error(
          `Destructive operation '${params.operation}' blocked. Set PARTNERIZE_ALLOW_DESTRUCTIVE=true in .env.`
        );
      }
      if (!params.confirmed) {
        throw new Error(
          `Destructive operation '${params.operation}' requires explicit confirm=true (--confirm).`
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
  // 1. PARTICIPATIONS (v3), CAMPAIGNS (v1), MY BRANDS (v3) & CAMREFS
  // -------------------------------------------------------------------------

  /**
   * Primary v3 Participations endpoint (/v3/partner/{partnerId}/participations).
   * Explicitly requests fields[]=camref, brand_id, promotional_countries, etc.
   * (fields[]/status[] enums verified against OpenAPI 1.4.99.)
   */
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

  /**
   * Legacy v1 Campaign details (/user/publisher/{publisher_id}/campaign/{status})
   * for deep flags omitted in v3 such as tq_enabled, cookie_period, and restricted_deep_linking.
   * Note: the v1 "Request Access to Campaigns" POST on this path is marked Obsolete in
   * OpenAPI 1.4.99 — joining goes through v2 campaign-requests instead.
   */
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
        defaultCommissionRate: c.default_commission_rate ?? c.default_commission_value ?? null,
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

  /**
   * v3 My Brands (/v3/partner/my-brands): surfaces brands & whether any guest network blocked the partner.
   */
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

    // NOTE: OpenAPI 1.4.99 defines no query parameters for this endpoint.
    // limit/offset/search follow the spec's global paging conventions and are
    // sent only when provided (or defaulted by callers).
    const query = new URLSearchParams();
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.offset !== undefined) query.set("offset", String(params.offset));
    if (params.search) query.set("search", params.search);

    const path = `/v2/publishers/${encodeURIComponent(params.publisherId)}/discovery/advertisers`;
    return this.cachedGet<Record<string, unknown>>({ path, query, refresh: params.refresh });
  }

  async listInvitations(params: { publisherId: string; refresh?: boolean }) {
    const path = `/v2/publishers/${encodeURIComponent(params.publisherId)}/invitations/advertisers/`;
    return this.cachedGet<Record<string, unknown>>({ path, refresh: params.refresh });
  }

  /**
   * Spec-exact Campaign Invitations v2 write: body requires { "campaign_ids": [...] } -> 204 No Content.
   */
  async respondToInvitations(params: {
    publisherId: string;
    action: "accept" | "decline";
    campaignIds: ReadonlyArray<string>;
    dryRun?: boolean;
    confirm?: boolean;
  }) {
    const path = `/v2/publishers/${encodeURIComponent(params.publisherId)}/invitations/${params.action}`;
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
        `get:/v2/publishers/${encodeURIComponent(params.publisherId)}/invitations/`,
        `get:/v3/partner/${encodeURIComponent(params.publisherId)}/participations`,
      ],
    });
  }

  /**
   * Spec-exact Campaign Requests v2 write: body requires
   * { "campaign_requests": [{ "advertiser_id": "...", "campaign_id": "..." }] } -> 201 Created.
   * Automatically resolves missing advertiser_id from Brand Discovery v2 if omitted.
   */
  async createCampaignRequests(params: {
    publisherId: string;
    requests: ReadonlyArray<CampaignJoinTarget>;
    dryRun?: boolean;
  }) {
    let discoveryLookup: Map<string, string> | null = null;
    const resolvedRequests: Array<{ advertiser_id: string; campaign_id: string }> = [];

    for (const item of params.requests) {
      let advertiserId = item.advertiserId?.trim();
      if (!advertiserId) {
        if (!discoveryLookup) {
          discoveryLookup = new Map<string, string>();
          const disc = await this.discoverBrands({
            publisherId: params.publisherId,
            limit: 200,
          });
          const advertisers = Array.isArray(disc.data.advertisers) ? disc.data.advertisers : [];
          for (const adv of advertisers) {
            const advRec = adv as Record<string, unknown>;
            const advId = typeof advRec.id === "string" ? advRec.id : null;
            const camps = Array.isArray(advRec.campaigns) ? advRec.campaigns : [];
            if (!advId) continue;
            for (const camp of camps) {
              const cId = (camp as Record<string, unknown>).id;
              if (typeof cId === "string") discoveryLookup.set(cId, advId);
            }
          }
        }
        advertiserId = discoveryLookup.get(item.campaignId);
      }

      if (!advertiserId) {
        throw new Error(
          `Could not auto-resolve advertiser_id for campaign_id '${item.campaignId}'. Supply advertiserId explicitly.`
        );
      }

      resolvedRequests.push({
        advertiser_id: advertiserId,
        campaign_id: item.campaignId,
      });
    }

    const path = `/v2/publishers/${encodeURIComponent(params.publisherId)}/campaign-requests`;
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
        `get:/v2/publishers/${encodeURIComponent(params.publisherId)}/discovery/`,
        `get:/v3/partner/${encodeURIComponent(params.publisherId)}/participations`,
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

  /**
   * Unblocks HTTP 403 code f0b71be3-c8be-4ff2-893e-2bc7f7a18156 by acknowledging updated v3 Campaign T&Cs.
   * Strict v3 schema: { partner_id, campaign_terms_and_conditions_id } (additionalProperties: false).
   */
  async acknowledgeCampaignTermsV3(params: {
    publisherId: string;
    campaignTermsAndConditionsId: string;
    dryRun?: boolean;
  }) {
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
        `get:/v3/partner/${encodeURIComponent(params.publisherId)}/participations`,
      ],
    });
  }

  // -------------------------------------------------------------------------
  // 3. CAMPAIGN COMMISSIONS, ATTRIBUTION & MONETIZATION ASSETS (v2 + v1)
  // -------------------------------------------------------------------------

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

    const [activeRes, attrRes] = await Promise.all([
      this.cachedGet<Record<string, unknown>>({
        path: `${baseCommPath}/active`,
        query: activeQuery,
        refresh: params.refresh,
      }),
      this.cachedGet<Record<string, unknown>>({
        path: `/v2/campaigns/${encodeURIComponent(params.campaignId)}/publishers/${encodeURIComponent(params.publisherId)}/attribution`,
        refresh: params.refresh,
      }).catch(() => ({ fromCache: false, data: null })),
    ]);

    if (!params.includeAllBreakdowns) {
      return {
        campaignId: params.campaignId,
        publisherId: params.publisherId,
        fromCache: activeRes.fromCache,
        activeCommissions: activeRes.data,
        attribution: attrRes.data,
      };
    }

    const [defaultRes, campRes, promoRes, tierRes, voucherCommRes, vouchersV1Res] =
      await Promise.all([
        this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/default`, refresh: params.refresh }),
        this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/campaign`, refresh: params.refresh }),
        this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/promotion`, refresh: params.refresh }),
        this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/tier`, refresh: params.refresh }),
        this.cachedGet<Record<string, unknown>>({ path: `${baseCommPath}/voucher`, refresh: params.refresh }),
        this.listCampaignVouchers({
          publisherId: params.publisherId,
          campaignId: params.campaignId,
          refresh: params.refresh,
        }),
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
    const path = `/v3/partner/analytics/${params.dataSource}/${params.endpoint}`;

    // Construct body strictly conforming to additionalProperties: false per endpoint type.
    // Verified against OpenAPI 1.4.99: count requires metrics (no group_by/top/interval);
    // explode requires metrics+group_by (allows interval, top, include_total_row_count,
    // output_date_time_format); filter requires group_by (NO metrics/top? top allowed,
    // no interval); timeseries requires metrics (allows interval, zerofill).
    // output_currency exists only on conversions schemas.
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
        throw new Error(`Analytics '${params.endpoint}' endpoint requires at least one groupBy dimension.`);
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
      outputCurrency: params.dataSource === "conversions" ? (params.outputCurrency ?? "USD") : null,
      totalRowCount,
      approximateMetrics,
      data: envelope.data ?? res.data,
    };

    this.store.setCached(cacheKey, path, resultPayload, 10 * 60 * 1000);
    return { fromCache: false, ...resultPayload };
  }

  // -------------------------------------------------------------------------
  // 5. V1 CURSOR-PAGINATED REPORTING & AUTOMATED DISPUTE CANDIDATE SCANNER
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
    // start_date is REQUIRED by OpenAPI 1.4.99 — default to a 30-day UTC window.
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

    // limit/cursor_id: prose-documented cursor pagination (max 300) even though
    // the parameter list omits them — see docs/REPORT-ANALYSIS.md.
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
    const commissions: Array<string | number> = [];
    const saleValues: Array<string | number> = [];

    const conversions = rawConversions.map((entry) => {
      const wrapper = entry as Record<string, unknown>;
      const conv = (wrapper.conversion_data as Record<string, unknown> | undefined) ?? wrapper;
      const valObj = conv.conversion_value as Record<string, unknown> | undefined;
      const rawItems = Array.isArray(conv.conversion_items) ? conv.conversion_items : [];

      const commVal = valObj?.publisher_commission ?? conv.publisher_commission;
      const saleVal = valObj?.value ?? conv.value;
      if (typeof commVal === "string" || typeof commVal === "number") commissions.push(commVal);
      if (typeof saleVal === "string" || typeof saleVal === "number") saleValues.push(saleVal);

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

    const hypermedia = data.hypermedia as { pagination?: { next_page?: string | null } } | undefined;
    const directCursor = typeof data.cursor_id === "string" || typeof data.cursor_id === "number"
      ? String(data.cursor_id)
      : null;
    const nextCursorId = directCursor ?? extractCursorFromNextPage(hypermedia?.pagination?.next_page);

    return {
      publisherId: params.publisherId,
      fromCache,
      count: typeof data.count === "number" ? data.count : conversions.length,
      nextCursorId,
      totalsByCurrency: {
        conversionCount: data.total_conversion_count ?? null,
        publisherCommission: data.total_publisher_commission ?? null,
        orderValue: data.total_value ?? null,
      },
      batchSum: {
        publisherCommission: sumMoneyValues(commissions),
        saleValue: sumMoneyValues(saleValues),
      },
      conversions,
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
   * Scans rejected conversions that have NOT yet been disputed (was_disputed === false),
   * joins each campaign_id with its approved v3 camref and v1 tq_enabled flag,
   * and generates ready-to-submit Transaction Query payloads.
   */
  async scanRejectedDisputeCandidates(params: {
    publisherId: string;
    startDate?: string;
    endDate?: string;
    minCommissionValue?: number;
    refresh?: boolean;
  }) {
    const [convReport, participations, v1Campaigns] = await Promise.all([
      this.getConversionsReport({
        publisherId: params.publisherId,
        startDate: params.startDate ?? defaultStartDateUtc(30),
        endDate: params.endDate,
        statuses: ["rejected"],
        limit: 300,
        refresh: params.refresh,
      }),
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

    const camrefByCampaign = new Map<string, string>();
    for (const p of participations.participations) {
      if (typeof p.campaignId === "string" && typeof p.camref === "string") {
        camrefByCampaign.set(p.campaignId, p.camref);
      }
    }

    const tqEnabledByCampaign = new Map<string, boolean>();
    for (const c of v1Campaigns.campaigns) {
      if (typeof c.campaignId === "string") {
        tqEnabledByCampaign.set(c.campaignId, c.tqEnabled !== "n");
      }
    }

    const minComm = params.minCommissionValue ?? 0;
    const candidates = [];

    for (const conv of convReport.conversions) {
      if (conv.wasDisputed) continue;
      const numericComm = Number(conv.publisherCommission ?? 0);
      if (numericComm < minComm) continue;

      const campId = typeof conv.campaignId === "string" ? conv.campaignId : "";
      const camref = camrefByCampaign.get(campId) ?? null;
      const tqAllowed = tqEnabledByCampaign.get(campId) ?? true;

      if (!tqAllowed) continue;

      candidates.push({
        conversionId: conv.conversionId,
        campaignId: campId,
        campaignTitle: conv.campaignTitle,
        camref,
        conversionReference: conv.conversionReference,
        conversionTime: conv.conversionTime,
        currency: conv.currency,
        saleValue: conv.saleValue,
        lostCommission: conv.publisherCommission,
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
                conversionValue:
                  typeof conv.saleValue === "number" ? conv.saleValue : Number(conv.saleValue) || undefined,
                conversionCurrency:
                  typeof conv.currency === "string" ? conv.currency : undefined,
                expectedCommission: numericComm > 0 ? numericComm : undefined,
                publisherReference: typeof conv.pubref === "string" && conv.pubref ? conv.pubref : undefined,
              }
            : null,
      });
    }

    return {
      publisherId: params.publisherId,
      scannedRejectedCount: convReport.conversions.length,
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

  /**
   * Spec-exact Transaction Query creation (/user/publisher/{publisher_id}/tq/create).
   * Field is `transaction_query_type` ('untracked' | 'incorrect_commission' | 'declined'); returns v1 job object.
   * Per-type required fields are a kit-side guardrail (the OpenAPI item schema is empty;
   * the spec example shows an untracked query carrying all fields).
   */
  async createTransactionQueries(params: {
    publisherId: string;
    queries: ReadonlyArray<TransactionQueryCreateItem>;
    dryRun?: boolean;
  }) {
    const path = `/user/publisher/${encodeURIComponent(params.publisherId)}/tq/create`;
    const serialized = params.queries.map((q) => ({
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

  async getJobV1(jobId: string) {
    const res = await this.requestRaw({
      method: "GET",
      path: `/job/${encodeURIComponent(jobId)}`,
    });
    return res.data as Record<string, unknown>;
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
      if (!params.deleteWebsiteId) throw new Error("deleteWebsiteId is required to delete a website.");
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
      throw new Error("Provide at least one website object in websites[].");
    }

    return this.executeMutation<Record<string, unknown>>({
      operation: `${params.action}_partner_websites`,
      method: params.action === "create" ? "POST" : "PUT",
      path,
      publisherId: params.publisherId,
      body: { websites: params.websites },
      dryRun: params.dryRun,
      invalidatePrefixes: [`get:${path}`],
    });
  }

  /**
   * Spec-exact v3 Partnerize Tags & Features (/v3/partner/partnerize-tags).
   * Create requires { name, scope: { partner } }; feature enable requires { name, config? }.
   */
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
      if (!params.name) throw new Error("Tag name is required for create_tag.");
      // Strict v3 schema: required ["name", "scope"], scope: { partner: publisherId }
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

    if (!params.tagId) throw new Error(`tagId is required for '${params.action}'.`);
    const tagPath = `${base}/${encodeURIComponent(params.tagId)}`;

    if (params.action === "update_tag") {
      const body: Record<string, unknown> = {};
      if (params.name !== undefined) body.name = params.name;
      if (params.active !== undefined) body.active = params.active;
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

    if (!params.featureName) throw new Error(`featureName is required for '${params.action}'.`);

    if (params.action === "enable_feature") {
      // Strict v3 schema: { name, config? }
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
    return this.cachedGet<Record<string, unknown>>({
      path: `/reference/${resource}`,
      refresh,
      ttlMs: REFERENCE_CACHE_TTL_MS,
    });
  }
}
