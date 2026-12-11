import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
  type PartnerizeSiteProfile,
  loadSiteProfiles,
  resolveEnvFilePath,
} from "./config.js";
import { PartnerizeError } from "./errors.js";

export interface SiteAliasOverride {
  alias?: string;
  pubrefPrefix?: string;
}

export interface SyncSitesSummary {
  dryRun: boolean;
  target: "sites_file" | "env_file";
  path: string;
  totalSites: number;
  added: PartnerizeSiteProfile[];
  updated: PartnerizeSiteProfile[];
  unchangedCount: number;
}

export function resolveDefaultSitesFilePath(): string {
  return resolve(homedir(), ".cache", "partnerize-kit", "sites.json");
}

export function normalizeDomainFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new PartnerizeError(`Invalid website URL '${rawUrl}'.`, {
      category: "USAGE",
      code: "INVALID_WEBSITE_URL",
    });
  }
  return parsed.hostname.toLowerCase().replace(/^www\./, "");
}

export function deriveSiteAlias(domain: string, usedAliases: Set<string>): string {
  const cleanDomain = domain.toLowerCase().replace(/^www\./, "");
  const parts = cleanDomain.split(".").filter(Boolean);
  const stem = (parts.length >= 2 ? parts.slice(0, -1).join("-") : cleanDomain)
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "site";

  if (!usedAliases.has(stem)) {
    usedAliases.add(stem);
    return stem;
  }
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem.slice(0, 28)}-${i}`;
    if (!usedAliases.has(candidate)) {
      usedAliases.add(candidate);
      return candidate;
    }
  }
  throw new PartnerizeError(`Could not generate unique site alias for domain '${domain}'.`, {
    category: "GENERAL",
    code: "ALIAS_COLLISION",
  });
}

export function derivePubrefPrefix(alias: string, usedPrefixes: Set<string>): string {
  const clean = alias
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 16);
  const base = clean || "pz";
  if (!usedPrefixes.has(base)) {
    usedPrefixes.add(base);
    return base;
  }
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 12)}${i}`;
    if (!usedPrefixes.has(candidate)) {
      usedPrefixes.add(candidate);
      return candidate;
    }
  }
  return base;
}

function serializeProfilesObject(
  profiles: Map<string, PartnerizeSiteProfile>
): Record<string, { publisherId: string; websiteId?: string; domain: string; pubrefPrefix?: string }> {
  const out: Record<
    string,
    { publisherId: string; websiteId?: string; domain: string; pubrefPrefix?: string }
  > = {};
  for (const [alias, p] of profiles.entries()) {
    out[alias] = {
      publisherId: p.publisherId,
      ...(p.websiteId ? { websiteId: p.websiteId } : {}),
      domain: p.domain,
      ...(p.pubrefPrefix ? { pubrefPrefix: p.pubrefPrefix } : {}),
    };
  }
  return out;
}

function writeFileAtomic0600(filePath: string, content: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Non-POSIX mount
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Non-POSIX mount
  }
}

function upsertEnvKey(envContent: string, key: string, value: string): string {
  const lineRegex = new RegExp(`^\\s*${key}=.*$`, "m");
  const newLine = `${key}=${value}`;
  if (lineRegex.test(envContent)) {
    return envContent.replace(lineRegex, newLine);
  }
  const trimmed = envContent.endsWith("\n") || envContent.length === 0 ? envContent : `${envContent}\n`;
  return `${trimmed}${newLine}\n`;
}

function commentOutEnvKey(envContent: string, key: string): string {
  const lineRegex = new RegExp(`^(${key}=.*)$`, "gm");
  return envContent.replace(lineRegex, "# Migrated to PARTNERIZE_SITES_FILE: $1");
}

/**
 * Persists the site profiles map to PARTNERIZE_SITES_FILE (preferred — instant hot-reload
 * across all MCP hosts without touching API keys in .env), or falls back to updating
 * PARTNERIZE_SITES_JSON inside .env + process.env.
 */
export function writeSitesRegistry(
  profiles: Map<string, PartnerizeSiteProfile>,
  options: { targetFile?: string; envFile?: string; dryRun?: boolean } = {}
): { target: "sites_file" | "env_file"; path: string; written: boolean; siteCount: number } {
  const serializedObj = serializeProfilesObject(profiles);
  const explicitSitesFile = options.targetFile?.trim() || process.env.PARTNERIZE_SITES_FILE?.trim();

  if (explicitSitesFile) {
    const resolvedFile = resolve(explicitSitesFile);
    if (!options.dryRun) {
      writeFileAtomic0600(resolvedFile, `${JSON.stringify(serializedObj, null, 2)}\n`);
    }
    return {
      target: "sites_file",
      path: resolvedFile,
      written: !options.dryRun,
      siteCount: profiles.size,
    };
  }

  const envPath = resolve(options.envFile?.trim() || resolveEnvFilePath());
  const compactJson = JSON.stringify(serializedObj);
  if (!options.dryRun) {
    const existing = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
    const updated = upsertEnvKey(existing, "PARTNERIZE_SITES_JSON", compactJson);
    writeFileAtomic0600(envPath, updated);
    process.env.PARTNERIZE_SITES_JSON = compactJson;
  }
  return {
    target: "env_file",
    path: envPath,
    written: !options.dryRun,
    siteCount: profiles.size,
  };
}

/**
 * Migrates inline PARTNERIZE_SITES_JSON in .env to a standalone 0600 JSON file
 * (default: ~/.cache/partnerize-kit/sites.json — outside any git repository)
 * and sets PARTNERIZE_SITES_FILE in .env for zero-restart MCP hot-reloading.
 */
export function migrateSitesToFile(options: {
  targetFile?: string;
  envFile?: string;
  dryRun?: boolean;
} = {}): {
  dryRun: boolean;
  sitesFilePath: string;
  envFilePath: string;
  siteCount: number;
} {
  const profiles = loadSiteProfiles();
  const sitesFilePath = resolve(options.targetFile?.trim() || resolveDefaultSitesFilePath());
  const envFilePath = resolve(options.envFile?.trim() || resolveEnvFilePath());

  if (!options.dryRun) {
    const serializedObj = serializeProfilesObject(profiles);
    writeFileAtomic0600(sitesFilePath, `${JSON.stringify(serializedObj, null, 2)}\n`);

    const existingEnv = existsSync(envFilePath) ? readFileSync(envFilePath, "utf8") : "";
    const withoutInline = commentOutEnvKey(existingEnv, "PARTNERIZE_SITES_JSON");
    const updatedEnv = upsertEnvKey(withoutInline, "PARTNERIZE_SITES_FILE", sitesFilePath);
    writeFileAtomic0600(envFilePath, updatedEnv);

    process.env.PARTNERIZE_SITES_FILE = sitesFilePath;
    delete process.env.PARTNERIZE_SITES_JSON;
  }

  return {
    dryRun: Boolean(options.dryRun),
    sitesFilePath,
    envFilePath,
    siteCount: profiles.size,
  };
}

export function syncSitesRegistryFromWebsites(params: {
  publisherId: string;
  websites: ReadonlyArray<{
    websiteId: string | null;
    websiteUrl: string;
    active?: string | null;
  }>;
  aliasOverrides?: Record<string, SiteAliasOverride>;
  targetFile?: string;
  envFile?: string;
  dryRun?: boolean;
}): SyncSitesSummary {
  const existing = loadSiteProfiles();
  const next = new Map<string, PartnerizeSiteProfile>(existing);

  const byDomain = new Map<string, string>();
  const byWebsiteId = new Map<string, string>();
  const usedAliases = new Set<string>();
  const usedPrefixes = new Set<string>();

  for (const [alias, profile] of next.entries()) {
    usedAliases.add(alias);
    if (profile.pubrefPrefix) usedPrefixes.add(profile.pubrefPrefix.toLowerCase());
    byDomain.set(profile.domain.toLowerCase().replace(/^www\./, ""), alias);
    if (profile.websiteId) byWebsiteId.set(profile.websiteId, alias);
  }

  const normalizedOverrides = new Map<string, SiteAliasOverride>();
  for (const [k, v] of Object.entries(params.aliasOverrides ?? {})) {
    normalizedOverrides.set(normalizeDomainFromUrl(k), v);
  }

  const added: PartnerizeSiteProfile[] = [];
  const updated: PartnerizeSiteProfile[] = [];
  let unchangedCount = 0;

  for (const site of params.websites) {
    if (site.active === "n") continue;
    let domain: string;
    try {
      domain = normalizeDomainFromUrl(site.websiteUrl);
    } catch {
      continue;
    }

    const existingAlias =
      (site.websiteId ? byWebsiteId.get(site.websiteId) : undefined) ?? byDomain.get(domain);

    if (existingAlias) {
      const current = next.get(existingAlias)!;
      const override = normalizedOverrides.get(domain);
      const nextWebsiteId = site.websiteId ?? current.websiteId;
      const nextPubrefPrefix = override?.pubrefPrefix ?? current.pubrefPrefix;
      const changed =
        current.publisherId !== params.publisherId ||
        current.websiteId !== nextWebsiteId ||
        current.domain !== domain ||
        current.pubrefPrefix !== nextPubrefPrefix;

      if (changed) {
        const merged: PartnerizeSiteProfile = {
          alias: existingAlias,
          publisherId: params.publisherId,
          websiteId: nextWebsiteId,
          domain,
          pubrefPrefix: nextPubrefPrefix,
        };
        next.set(existingAlias, merged);
        updated.push(merged);
      } else {
        unchangedCount++;
      }
      continue;
    }

    const override = normalizedOverrides.get(domain);
    const alias =
      override?.alias?.trim() && !usedAliases.has(override.alias.trim())
        ? override.alias.trim()
        : deriveSiteAlias(domain, usedAliases);
    usedAliases.add(alias);

    const pubrefPrefix =
      override?.pubrefPrefix?.trim() || derivePubrefPrefix(alias, usedPrefixes);
    usedPrefixes.add(pubrefPrefix.toLowerCase());

    const created: PartnerizeSiteProfile = {
      alias,
      publisherId: params.publisherId,
      websiteId: site.websiteId,
      domain,
      pubrefPrefix,
    };
    next.set(alias, created);
    byDomain.set(domain, alias);
    if (site.websiteId) byWebsiteId.set(site.websiteId, alias);
    added.push(created);
  }

  const writeResult = writeSitesRegistry(next, {
    targetFile: params.targetFile,
    envFile: params.envFile,
    dryRun: params.dryRun,
  });

  return {
    dryRun: Boolean(params.dryRun),
    target: writeResult.target,
    path: writeResult.path,
    totalSites: next.size,
    added,
    updated,
    unchangedCount,
  };
}
