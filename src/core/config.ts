import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { PROJECT_ROOT } from "../project-root.js";
import * as z from "zod/v4";
import { PartnerizeError } from "./errors.js";

export function resolveEnvFilePath(): string {
  return process.env.PARTNERIZE_ENV_FILE?.trim() || resolve(PROJECT_ROOT, ".env");
}

const ENV_PATH = resolveEnvFilePath();
if (existsSync(ENV_PATH)) {
  process.loadEnvFile(ENV_PATH);
}

// Strict Partnerize ID pattern for publishers, campaigns, camrefs, links, tags, jobs, etc.
export const PZ_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

// Separate permissive pattern ONLY for Partnerize invitation IDs, which may contain '|'.
export const PZ_INVITATION_ID_REGEX = /^[a-zA-Z0-9_|-]{1,64}$/;

const SiteProfileSchema = z.object({
  publisherId: z.string().trim().regex(PZ_ID_REGEX, "Valid Partnerize publisher_id required"),
  websiteId: z.string().trim().regex(PZ_ID_REGEX).optional(),
  domain: z.string().trim().min(3),
  pubrefPrefix: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{1,32}$/)
    .optional(),
});

const SitesMapSchema = z.record(z.string().min(1), SiteProfileSchema);

export interface PartnerizeSiteProfile {
  alias: string;
  publisherId: string;
  websiteId: string | null;
  domain: string;
  pubrefPrefix: string | null;
}

export interface PartnerizeRuntimeConfig {
  baseUrl: string;
  basicAuthHeader: string;
  restTpsLimit: number;
  analyticsTpsLimit: number;
  writesEnabled: boolean;
  destructiveAllowed: boolean;
}

export function resolveStateDbPath(): string {
  const explicit = process.env.PARTNERIZE_STATE_DB_PATH?.trim();
  if (explicit) return resolve(explicit);
  return resolve(homedir(), ".cache", "partnerize-kit", "state.sqlite");
}

function validateBaseUrl(rawUrl: string): string {
  const normalized = rawUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new PartnerizeError(`Invalid PARTNERIZE_BASE_URL '${rawUrl}'.`, {
      category: "USAGE",
      code: "INVALID_BASE_URL",
    });
  }
  const isLocal =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new PartnerizeError(
      `Refusing insecure PARTNERIZE_BASE_URL '${rawUrl}': HTTPS is required for non-localhost endpoints to protect Basic Auth credentials.`,
      { category: "AUTH", code: "INSECURE_BASE_URL" }
    );
  }
  if (parsed.username || parsed.password) {
    throw new PartnerizeError("PARTNERIZE_BASE_URL must not embed credentials.", {
      category: "AUTH",
      code: "INVALID_BASE_URL",
    });
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

// Status is available before credentials are set and must reflect the same gates as writes.
export function getWriteFlags(): Pick<PartnerizeRuntimeConfig, "writesEnabled" | "destructiveAllowed"> {
  return {
    writesEnabled: process.env.PARTNERIZE_ENABLE_WRITES?.trim().toLowerCase() === "true",
    destructiveAllowed: process.env.PARTNERIZE_ALLOW_DESTRUCTIVE?.trim().toLowerCase() === "true",
  };
}

export function getRuntimeConfig(): PartnerizeRuntimeConfig {
  const appKey = process.env.PARTNERIZE_APPLICATION_KEY?.trim();
  const apiKey = process.env.PARTNERIZE_USER_API_KEY?.trim();

  if (!appKey || !apiKey) {
    throw new PartnerizeError(
      "Missing Partnerize credentials. Set PARTNERIZE_APPLICATION_KEY and PARTNERIZE_USER_API_KEY in .env.",
      {
        category: "AUTH",
        code: "MISSING_CREDENTIALS",
        hint: "Copy .env.example to .env (chmod 600 .env) and populate PARTNERIZE_APPLICATION_KEY + PARTNERIZE_USER_API_KEY.",
      }
    );
  }

  const encoded = Buffer.from(`${appKey}:${apiKey}`, "utf8").toString("base64");
  const rawRestTps = Number(process.env.PARTNERIZE_TPS_LIMIT ?? "3");
  const rawAnalyticsTps = Number(process.env.PARTNERIZE_ANALYTICS_TPS_LIMIT ?? "1");
  const baseUrl = validateBaseUrl(process.env.PARTNERIZE_BASE_URL?.trim() || "https://api.partnerize.com");

  return {
    baseUrl,
    basicAuthHeader: `Basic ${encoded}`,
    restTpsLimit: Number.isFinite(rawRestTps) && rawRestTps > 0 && rawRestTps <= 20 ? rawRestTps : 3,
    analyticsTpsLimit:
      Number.isFinite(rawAnalyticsTps) && rawAnalyticsTps > 0 && rawAnalyticsTps <= 10
        ? rawAnalyticsTps
        : 1,
    ...getWriteFlags(),
  };
}

export function loadSiteProfiles(): Map<string, PartnerizeSiteProfile> {
  const map = new Map<string, PartnerizeSiteProfile>();
  const sitesFile = process.env.PARTNERIZE_SITES_FILE?.trim();
  const rawJson = sitesFile
    ? readFileSync(resolve(sitesFile), "utf8")
    : process.env.PARTNERIZE_SITES_JSON?.trim();

  if (rawJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      throw new PartnerizeError(
        `Invalid JSON in PARTNERIZE_SITES_JSON: ${err instanceof Error ? err.message : String(err)}`,
        { category: "USAGE", code: "INVALID_SITES_JSON" }
      );
    }
    const validated = SitesMapSchema.parse(parsed);
    for (const [alias, cfg] of Object.entries(validated)) {
      map.set(alias, {
        alias,
        publisherId: cfg.publisherId,
        websiteId: cfg.websiteId ?? null,
        domain: cfg.domain,
        pubrefPrefix: cfg.pubrefPrefix ?? null,
      });
    }
  }

  return map;
}

/**
 * Resolves a site profile for tools like `deeplink` that do not require a publisherId
 * when no site is configured, while still honoring PARTNERIZE_DEFAULT_SITE and strictly
 * rejecting unknown explicit `--site` aliases.
 */
export function resolveSiteProfileOptional(site?: string): PartnerizeSiteProfile | null {
  const profiles = loadSiteProfiles();
  const explicit = site?.trim();
  if (explicit) {
    const matched = profiles.get(explicit);
    if (!matched) {
      const known = Array.from(profiles.keys()).join(", ") || "none";
      throw new PartnerizeError(
        `Unknown Partnerize site alias '${explicit}'. Configured sites: ${known}.`,
        { category: "USAGE", code: "UNKNOWN_SITE_ALIAS" }
      );
    }
    return matched;
  }

  const defaultAlias = process.env.PARTNERIZE_DEFAULT_SITE?.trim();
  if (defaultAlias && profiles.has(defaultAlias)) {
    return profiles.get(defaultAlias)!;
  }
  return null;
}

export function resolvePublisherTarget(options: {
  site?: string;
  publisherId?: string;
}): {
  publisherId: string;
  websiteId: string | null;
  siteAlias: string | null;
  domain: string | null;
  pubrefPrefix: string | null;
} {
  const profiles = loadSiteProfiles();
  const explicitSite = options.site?.trim();
  const targetAlias = explicitSite || process.env.PARTNERIZE_DEFAULT_SITE?.trim();

  if (explicitSite && !profiles.has(explicitSite)) {
    const known = Array.from(profiles.keys()).join(", ") || "none";
    throw new PartnerizeError(
      `Unknown Partnerize site alias '${explicitSite}'. Configured sites: ${known}.`,
      { category: "USAGE", code: "UNKNOWN_SITE_ALIAS" }
    );
  }

  if (options.publisherId?.trim()) {
    const cleanId = options.publisherId.trim();
    if (!PZ_ID_REGEX.test(cleanId)) {
      throw new PartnerizeError(`Invalid Partnerize publisherId '${cleanId}'.`, {
        category: "USAGE",
        code: "INVALID_PUBLISHER_ID",
      });
    }
    const matchedSite = targetAlias ? profiles.get(targetAlias) : undefined;
    return {
      publisherId: cleanId,
      websiteId: matchedSite?.websiteId ?? null,
      siteAlias: matchedSite?.alias ?? null,
      domain: matchedSite?.domain ?? null,
      pubrefPrefix: matchedSite?.pubrefPrefix ?? null,
    };
  }

  if (targetAlias && profiles.has(targetAlias)) {
    const profile = profiles.get(targetAlias)!;
    return {
      publisherId: profile.publisherId,
      websiteId: profile.websiteId,
      siteAlias: profile.alias,
      domain: profile.domain,
      pubrefPrefix: profile.pubrefPrefix,
    };
  }

  const defaultPubId = process.env.PARTNERIZE_DEFAULT_PUBLISHER_ID?.trim();
  if (defaultPubId && PZ_ID_REGEX.test(defaultPubId)) {
    return {
      publisherId: defaultPubId,
      websiteId: null,
      siteAlias: null,
      domain: null,
      pubrefPrefix: null,
    };
  }

  throw new PartnerizeError(
    "No Partnerize publisher_id resolved. Pass publisherId, pass a configured --site alias, or set PARTNERIZE_DEFAULT_PUBLISHER_ID in .env.",
    {
      category: "USAGE",
      code: "MISSING_PUBLISHER_ID",
      hint: "Set PARTNERIZE_DEFAULT_PUBLISHER_ID or PARTNERIZE_SITES_JSON + PARTNERIZE_DEFAULT_SITE in .env.",
    }
  );
}

export function formatPubref(prefix: string | null, rawPubref?: string): string | undefined {
  const cleaned = rawPubref?.trim().replace(/[^a-zA-Z0-9 :\-_.,;#]/g, "-");
  if (!cleaned && !prefix) return undefined;
  if (!cleaned && prefix) return prefix;
  if (prefix && cleaned && !cleaned.startsWith(`${prefix}__`)) {
    return `${prefix}__${cleaned}`.slice(0, 128);
  }
  return cleaned?.slice(0, 128);
}
