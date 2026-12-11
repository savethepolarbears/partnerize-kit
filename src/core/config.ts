import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod/v4";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ENV_PATH = process.env.PARTNERIZE_ENV_FILE ?? resolve(PROJECT_ROOT, ".env");

if (existsSync(ENV_PATH)) {
  process.loadEnvFile(ENV_PATH);
}

// Partnerize IDs are alphanumeric (e.g. 1l1007802, 111111l13, 4d36c720be593);
// invitation IDs can include '|'. No pattern is mandated by the OpenAPI spec
// (all ID params are plain strings), so this kit-side regex stays permissive.
export const PZ_ID_REGEX = /^[a-zA-Z0-9_|-]{1,64}$/;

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

export function getRuntimeConfig(): PartnerizeRuntimeConfig {
  const appKey = process.env.PARTNERIZE_APPLICATION_KEY?.trim();
  const apiKey = process.env.PARTNERIZE_USER_API_KEY?.trim();

  if (!appKey || !apiKey) {
    throw new Error(
      "Missing Partnerize credentials. Set PARTNERIZE_APPLICATION_KEY and PARTNERIZE_USER_API_KEY in .env."
    );
  }

  const encoded = Buffer.from(`${appKey}:${apiKey}`, "utf8").toString("base64");
  const rawRestTps = Number(process.env.PARTNERIZE_TPS_LIMIT ?? "3");
  const rawAnalyticsTps = Number(process.env.PARTNERIZE_ANALYTICS_TPS_LIMIT ?? "1");

  return {
    baseUrl: (process.env.PARTNERIZE_BASE_URL?.trim() || "https://api.partnerize.com").replace(
      /\/+$/,
      ""
    ),
    basicAuthHeader: `Basic ${encoded}`,
    restTpsLimit: Number.isFinite(rawRestTps) && rawRestTps > 0 && rawRestTps <= 20 ? rawRestTps : 3,
    analyticsTpsLimit:
      Number.isFinite(rawAnalyticsTps) && rawAnalyticsTps > 0 && rawAnalyticsTps <= 10
        ? rawAnalyticsTps
        : 1,
    writesEnabled: process.env.PARTNERIZE_ENABLE_WRITES?.trim().toLowerCase() === "true",
    destructiveAllowed: process.env.PARTNERIZE_ALLOW_DESTRUCTIVE?.trim().toLowerCase() === "true",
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
      throw new Error(
        `Invalid JSON in PARTNERIZE_SITES_JSON: ${err instanceof Error ? err.message : String(err)}`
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
  const targetAlias = options.site?.trim() || process.env.PARTNERIZE_DEFAULT_SITE?.trim();

  if (options.publisherId?.trim()) {
    const cleanId = options.publisherId.trim();
    if (!PZ_ID_REGEX.test(cleanId)) {
      throw new Error(`Invalid Partnerize publisherId '${cleanId}'.`);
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

  if (options.site?.trim() && !profiles.has(options.site.trim())) {
    const known = Array.from(profiles.keys()).join(", ") || "none";
    throw new Error(`Unknown Partnerize site alias '${options.site}'. Configured sites: ${known}.`);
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

  throw new Error(
    "No Partnerize publisher_id resolved. Pass publisherId, pass a configured --site alias, or set PARTNERIZE_DEFAULT_PUBLISHER_ID in .env."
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
