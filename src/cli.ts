#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  formatPubref,
  getWriteFlags,
  loadSiteProfiles,
  resolvePublisherTarget,
  resolveSiteProfileOptional,
} from "./core/config.js";
import { buildPrfDeepLink } from "./core/deeplink.js";
import { PartnerizeError, toStructuredError } from "./core/errors.js";
import type {
  AnalyticsFilterClause,
  AnalyticsOrderClause,
  OnboardWebsiteInput,
  ReferenceResource,
  TransactionQueryType,
} from "./core/partnerize-client.js";
import { PartnerizeClient } from "./core/partnerize-client.js";
import { TqItemSchema } from "./core/schemas.js";
import { migrateSitesToFile } from "./core/site-registry.js";
import { PartnerizeSqliteStore } from "./core/sqlite-store.js";
import { MCP_SERVER_VERSION, startPartnerizeMcpStdio } from "./mcp-server.js";

const USAGE = `partnerize-kit v${MCP_SERVER_VERSION} (pz) — OpenAPI 1.4.99 Partnerize CLI & MCP

Read, Analytics & Diagnostics Commands:
  pz status [--limit 20]
  pz doctor [--site <alias>] [--refresh]
  pz participations [--status a,p,r,t] [--campaign-status a,r] [--v1] [--site <alias>] [--refresh]
  pz brands [--site <alias>] [--refresh]
  pz discover [--advertiser <id>] [--search <term>] [--limit 50] [--offset 0] [--site <alias>] [--refresh]
  pz invitations [--site <alias>] [--refresh]
  pz terms [--campaigns <id1,id2>] [--v3] [--terms-id <id>] [--custom-terms-id <id>] [--locale en] [--site <alias>]
  pz yield --campaign <id> [--all] [--site <alias>] [--refresh]
  pz vouchers --campaign <id> [--site <alias>] [--refresh]
  pz feeds [--campaign <id>] [--site <alias>] [--refresh]
  pz analytics --source conversions|clicks|impressions --endpoint count|explode|timeseries|filter --start YYYY-MM-DD --end YYYY-MM-DD [--group campaign,publisher_reference] [--metrics m1,m2] [--filter <json>] [--order field:DESCENDING] [--currency EUR] [--interval P1D] [--interval-field date_time] [--timezone UTC] [--zerofill true|false] [--top 50] [--site <alias>]
  pz conversions [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--status approved,pending,rejected] [--currency EUR] [--campaign <id>] [--pubref <slug>] [--cursor <id>] [--site <alias>]
  pz conversions:export [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--currency EUR] [--conversion-id <id>] [--order <ref>] [--limit 500] [--raw] [--out <file.csv>] [--site <alias>]
  pz tq:scan [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--currency EUR] [--min-commission 5] [--max-pages 20] [--site <alias>] [--refresh]
  pz tq:list [--state pending|approved|rejected] [--type untracked|incorrect_commission|declined] [--campaign <id>] [--site <alias>]
  pz financials [--selfbills] [--selfbill-id <id>] [--payment-details] [--site <alias>] [--refresh]
  pz links [--link <id>] [--limit 50] [--offset 0] [--site <alias>] [--refresh]
  pz websites [--website <id>] [--site <alias>] [--refresh]
  pz websites:validate --url <https://...>
  pz tags [--tag <id>] [--catalog] [--site <alias>] [--refresh]
  pz job --id <jobId> [--include-output]
  pz ref --type country|currency|timezone|device|user_context|traffic_source|conversion_type|conversion_metric|partnership_model|vertical|website_types
  pz deeplink --camref <camref> [--creativeref <ref>] [--adref <ref>] [--url <https://...>] [--pubref <slug>] [--domain <https://prf.hn>] [--encode-destination | --raw-destination] [--site <alias>]

Actionable Write Commands (Logged to SQLite mutation_log; pass --dry-run to preview):
  pz links:create --campaign <id> [--url <https://...>] [--pubref <slug>] [--desc <text>] [--site <alias>] [--dry-run]
  pz links:update --link <linkId> [--campaign <id>] [--url <https://...>] [--pubref <slug>] [--active true|false] [--desc <text>] [--site <alias>] [--dry-run]
  pz campaigns:apply --campaigns <campId1[:advId1],campId2[:advId2]> [--site <alias>] [--dry-run]
  pz invitations:accept --campaigns <campId1,campId2> [--site <alias>] [--dry-run]
  pz invitations:decline --campaigns <campId1,campId2> --confirm [--site <alias>] [--dry-run]
  pz terms:ack --terms-id <v3TermsId> [--site <alias>] [--dry-run]
  pz tq:create --camref <ref> --type untracked|incorrect_commission|declined --order <ref> [--date "YYYY-MM-DD HH:mm:ss"] [--value 120.00] [--currency EUR] [--expected 12.00] [--pubref <slug>] [--notes <text>] [--dry-run]
  pz tq:delete --id <tqId> --confirm [--site <alias>] [--dry-run]
  pz websites:create (--url <https://...> | --urls <u1,u2,...> | --file <sites.json>) [--name <title>] [--country US] [--desc <text>] [--website-type <id>] [--vertical <id>] [--primary y|n] [--alias <alias>] [--prefix <pubrefPrefix>] [--validate] [--sync-sites] [--site <alias>] [--dry-run]
  pz websites:update --website <id> [--url <https://...>] [--name <title>] [--country NL] [--desc <text>] [--website-type <id>] [--vertical <id>] [--site <alias>] [--dry-run]
  pz websites:delete --website <id> --confirm [--site <alias>] [--dry-run]
  pz sites:sync [--file <path>] [--site <alias>] [--dry-run]
  pz sites:migrate-file [--file <path>] [--dry-run]
  pz tags:create --name <tagName> [--site <alias>] [--dry-run]
  pz tags:update --tag <tagId> [--name <tagName>] [--active true|false] [--site <alias>] [--dry-run]
  pz tags:delete --tag <tagId> --confirm [--site <alias>] [--dry-run]
  pz tags:enable-feature --tag <tagId> --feature <featureName> [--config <json>] [--site <alias>] [--dry-run]
  pz tags:disable-feature --tag <tagId> --feature <featureName> --confirm [--site <alias>] [--dry-run]

Server & Introspection:
  pz mcp
  pz --describe
  pz --version

Global Flags:
  --json    Emit structured JSON error objects on stderr (with semantic exit codes 0/1/2/3/4/5)
  --help    Show this help text
`;

const COMMAND_ALIASES = new Map([
  ["campaigns", "participations"],
  ["commissions", "yield"],
  ["balance", "financials"],
]);

const CLI_SCHEMA_DESCRIPTION = {
  name: "partnerize-kit",
  binary: "pz",
  version: MCP_SERVER_VERSION,
  aliases: Object.fromEntries(COMMAND_ALIASES),
  exitCodes: {
    0: "Success",
    1: "General error",
    2: "Usage or validation error",
    3: "Precondition blocked (e.g. writes disabled, not found)",
    4: "Authentication or authorization error (HTTP 401/403 or missing credentials)",
    5: "Transient error (HTTP 429, 5xx, timeout, network)",
  },
  commands: [
    "status",
    "doctor",
    "participations",
    "brands",
    "discover",
    "invitations",
    "terms",
    "yield",
    "vouchers",
    "feeds",
    "analytics",
    "conversions",
    "conversions:export",
    "tq:scan",
    "tq:list",
    "financials",
    "links",
    "websites",
    "websites:validate",
    "tags",
    "job",
    "ref",
    "deeplink",
    "links:create",
    "links:update",
    "campaigns:apply",
    "invitations:accept",
    "invitations:decline",
    "terms:ack",
    "tq:create",
    "tq:delete",
    "websites:create",
    "websites:update",
    "websites:delete",
    "sites:sync",
    "sites:migrate-file",
    "tags:create",
    "tags:update",
    "tags:delete",
    "tags:enable-feature",
    "tags:disable-feature",
    "mcp",
  ],
};

function splitCsv(val?: string): string[] {
  return val ? val.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

function parseStrictNumber(label: string, raw?: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PartnerizeError(`Flag ${label} requires a numeric value.`, {
      category: "USAGE",
      code: "INVALID_NUMBER",
    });
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw new PartnerizeError(`Invalid numeric value for ${label}: '${raw}'.`, {
      category: "USAGE",
      code: "INVALID_NUMBER",
    });
  }
  return num;
}

function parseStrictBoolean(label: string, raw?: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const lowered = raw.trim().toLowerCase();
  if (lowered === "true" || lowered === "1") return true;
  if (lowered === "false" || lowered === "0") return false;
  throw new PartnerizeError(`Invalid boolean value for ${label}: '${raw}'. Expected 'true' or 'false'.`, {
    category: "USAGE",
    code: "INVALID_BOOLEAN",
  });
}

function parseAnalyticsFilterArg(raw?: string): AnalyticsFilterClause[] | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new PartnerizeError(
        `Invalid JSON for --filter: ${err instanceof Error ? err.message : String(err)}`,
        { category: "USAGE", code: "INVALID_FILTER" }
      );
    }
    return (Array.isArray(parsed) ? parsed : [parsed]) as AnalyticsFilterClause[];
  }
  // Support compact syntax: field=value or field:OP:value (comma-separated clauses)
  return splitCsv(trimmed).map((clause) => {
    const colonParts = clause.split(":");
    if (colonParts.length >= 3) {
      const [field, op, ...rest] = colonParts;
      return {
        field: field!.trim(),
        operator: op!.trim().toUpperCase() as AnalyticsFilterClause["operator"],
        value: rest.join(":").trim(),
      };
    }
    const eqIdx = clause.indexOf("=");
    if (eqIdx > 0) {
      return {
        field: clause.slice(0, eqIdx).trim(),
        operator: "EQUALS",
        value: clause.slice(eqIdx + 1).trim(),
      };
    }
    throw new PartnerizeError(
      `Invalid --filter clause '${clause}'. Use JSON array or 'field=value' / 'field:OPERATOR:value'.`,
      { category: "USAGE", code: "INVALID_FILTER" }
    );
  });
}

function parseAnalyticsOrderArg(raw?: string): AnalyticsOrderClause[] | undefined {
  if (!raw?.trim()) return undefined;
  return splitCsv(raw).map((token) => {
    const [field, dirRaw] = token.split(":");
    const dir = (dirRaw?.trim().toUpperCase() || "DESCENDING") as "ASCENDING" | "DESCENDING";
    if (!field?.trim() || (dir !== "ASCENDING" && dir !== "DESCENDING")) {
      throw new PartnerizeError(
        `Invalid --order clause '${token}'. Expected 'field:ASCENDING' or 'field:DESCENDING'.`,
        { category: "USAGE", code: "INVALID_ORDER" }
      );
    }
    return { field: field.trim(), direction: dir };
  });
}

// parseArgs can itself fail. Choose the stderr format before parsing any options.
const args = process.argv.slice(2);
const separator = args.indexOf("--");
const jsonErrorsEnabled =
  args.slice(0, separator === -1 ? args.length : separator).includes("--json") ||
  process.env.PARTNERIZE_JSON_ERRORS?.trim().toLowerCase() === "true";

async function runCli(): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
      describe: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      site: { type: "string", short: "s" },
      "publisher-id": { type: "string" },
      status: { type: "string" },
      "campaign-status": { type: "string" },
      v1: { type: "boolean", default: false },
      v3: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      catalog: { type: "boolean", default: false },
      selfbills: { type: "boolean", default: false },
      "selfbill-id": { type: "string" },
      "payment-details": { type: "boolean", default: false },
      advertiser: { type: "string" },
      search: { type: "string" },
      locale: { type: "string" },
      campaign: { type: "string" },
      campaigns: { type: "string" },
      "terms-id": { type: "string" },
      "custom-terms-id": { type: "string" },
      link: { type: "string" },
      website: { type: "string" },
      tag: { type: "string" },
      feature: { type: "string" },
      config: { type: "string" },
      id: { type: "string" },
      "include-output": { type: "boolean", default: false },
      camref: { type: "string" },
      creativeref: { type: "string" },
      adref: { type: "string" },
      "encode-destination": { type: "boolean", default: false },
      "raw-destination": { type: "boolean", default: false },
      url: { type: "string" },
      urls: { type: "string" },
      file: { type: "string" },
      "website-type": { type: "string" },
      vertical: { type: "string" },
      primary: { type: "string" },
      alias: { type: "string" },
      prefix: { type: "string" },
      validate: { type: "boolean", default: false },
      "sync-sites": { type: "boolean", default: false },
      "no-skip-existing": { type: "boolean", default: false },
      domain: { type: "string" },
      name: { type: "string" },
      country: { type: "string" },
      pubref: { type: "string" },
      desc: { type: "string" },
      notes: { type: "string" },
      active: { type: "string" },
      source: { type: "string" },
      endpoint: { type: "string" },
      group: { type: "string" },
      metrics: { type: "string" },
      filter: { type: "string" },
      order: { type: "string" },
      interval: { type: "string" },
      "interval-field": { type: "string" },
      timezone: { type: "string" },
      zerofill: { type: "string" },
      top: { type: "string" },
      start: { type: "string" },
      end: { type: "string" },
      cursor: { type: "string" },
      "conversion-id": { type: "string" },
      raw: { type: "boolean", default: false },
      out: { type: "string" },
      state: { type: "string" },
      type: { type: "string" },
      date: { type: "string" },
      "order-ref": { type: "string" },
      value: { type: "string" },
      currency: { type: "string" },
      expected: { type: "string" },
      "min-commission": { type: "string" },
      "max-pages": { type: "string" },
      limit: { type: "string" },
      offset: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      confirm: { type: "boolean", default: false },
      refresh: { type: "boolean", short: "r", default: false },
    },
  });

  if (values.version) {
    console.log(MCP_SERVER_VERSION);
    return;
  }

  if (values.describe) {
    console.log(JSON.stringify(CLI_SCHEMA_DESCRIPTION, null, 2));
    return;
  }

  const requested = positionals[0];
  if (values.help || !requested) {
    console.log(USAGE);
    return;
  }

  const cmd = COMMAND_ALIASES.get(requested) ?? requested;
  if (!CLI_SCHEMA_DESCRIPTION.commands.includes(cmd)) {
    throw new PartnerizeError(`Unknown subcommand '${cmd}'. Run 'pz --help' for usage.`, {
      category: "USAGE",
      code: "UNKNOWN_COMMAND",
    });
  }
  if (positionals.length > 1) {
    throw new PartnerizeError("Expected one subcommand followed by flags. Run 'pz --help' for usage.", {
      category: "USAGE",
      code: "UNEXPECTED_ARGUMENT",
    });
  }

  if (cmd === "mcp") {
    startPartnerizeMcpStdio();
    return;
  }

  if (cmd === "deeplink") {
    if (!values.camref) {
      throw new PartnerizeError("--camref is required for pz deeplink.", {
        category: "USAGE",
        code: "MISSING_CAMREF",
      });
    }
    if (values["encode-destination"] && values["raw-destination"]) {
      throw new PartnerizeError("Cannot combine --encode-destination and --raw-destination.", {
        category: "USAGE",
        code: "CONFLICTING_FLAGS",
      });
    }
    const profile = resolveSiteProfileOptional(values.site);
    const encodeDestination = values["encode-destination"]
      ? true
      : values["raw-destination"]
        ? false
        : undefined;
    const built = buildPrfDeepLink({
      camref: values.camref,
      creativeref: values.creativeref,
      pubref: formatPubref(profile?.pubrefPrefix ?? null, values.pubref),
      adref: values.adref,
      destinationUrl: values.url,
      trackingDomain: values.domain,
      encodeDestination,
    });
    console.log(JSON.stringify(built, null, 2));
    return;
  }

  if (cmd === "sites:migrate-file") {
    console.log(
      JSON.stringify(
        migrateSitesToFile({
          targetFile: values.file,
          dryRun: values["dry-run"],
        }),
        null,
        2
      )
    );
    return;
  }

  const store = new PartnerizeSqliteStore();
  try {
    if (cmd === "status") {
      const limit = parseStrictNumber("--limit", values.limit) ?? 20;
      console.log(
        JSON.stringify(
          {
            version: MCP_SERVER_VERSION,
            defaultSite: process.env.PARTNERIZE_DEFAULT_SITE ?? null,
            ...getWriteFlags(),
            sites: Array.from(loadSiteProfiles().values()),
            rateLimitTelemetry: store.getRateLimitTelemetry(),
            recentMutations: store.listMutations(limit),
          },
          null,
          2
        )
      );
      return;
    }

    const client = new PartnerizeClient(store);

    if (cmd === "job") {
      if (!values.id) {
        throw new PartnerizeError("Pass --id <jobId>.", { category: "USAGE", code: "MISSING_JOB_ID" });
      }
      console.log(
        JSON.stringify(
          await client.getJobV1(values.id, { includeOutput: values["include-output"] }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "ref") {
      if (!values.type) {
        throw new PartnerizeError("Pass --type <country|currency|timezone|device|...>.", {
          category: "USAGE",
          code: "MISSING_REF_TYPE",
        });
      }
      console.log(
        JSON.stringify(
          await client.getReferenceData(values.type as ReferenceResource, values.refresh),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "websites:validate") {
      if (!values.url) {
        throw new PartnerizeError("Pass --url <https://...>.", { category: "USAGE", code: "MISSING_URL" });
      }
      console.log(JSON.stringify(await client.validatePartnerWebsite(values.url), null, 2));
      return;
    }

    if (cmd === "terms" && values["terms-id"] && values.v3) {
      console.log(
        JSON.stringify(
          await client.getCampaignTermsByIdV3({
            termsId: values["terms-id"],
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    const target = resolvePublisherTarget({
      site: values.site,
      publisherId: values["publisher-id"],
    });

    if (cmd === "doctor") {
      console.log(
        JSON.stringify(
          await client.runDoctor({
            publisherId: target.publisherId,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "participations") {
      if (values.v1) {
        const rawStatus = values.status;
        const st: "a" | "p" | "r" = rawStatus === "p" || rawStatus === "r" ? rawStatus : "a";
        console.log(
          JSON.stringify(
            await client.listCampaignsV1({
              publisherId: target.publisherId,
              status: st,
              refresh: values.refresh,
            }),
            null,
            2
          )
        );
        return;
      }
      const statuses = splitCsv(values.status) as Array<"a" | "p" | "r" | "t">;
      const campStatuses = splitCsv(values["campaign-status"]) as Array<"a" | "r">;
      console.log(
        JSON.stringify(
          await client.listParticipationsV3({
            publisherId: target.publisherId,
            statuses: statuses.length ? statuses : ["a"],
            campaignStatuses: campStatuses.length ? campStatuses : ["a"],
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "brands") {
      console.log(
        JSON.stringify(
          await client.listMyBrandsV3({ publisherId: target.publisherId, refresh: values.refresh }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "discover") {
      console.log(
        JSON.stringify(
          await client.discoverBrands({
            publisherId: target.publisherId,
            advertiserId: values.advertiser,
            search: values.search,
            limit: parseStrictNumber("--limit", values.limit) ?? 50,
            offset: parseStrictNumber("--offset", values.offset) ?? 0,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "invitations") {
      console.log(
        JSON.stringify(
          await client.listInvitations({ publisherId: target.publisherId, refresh: values.refresh }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "terms") {
      if (values["custom-terms-id"]) {
        console.log(
          JSON.stringify(
            await client.getCustomTermsV1({
              publisherId: target.publisherId,
              customTermsId: values["custom-terms-id"],
              refresh: values.refresh,
            }),
            null,
            2
          )
        );
        return;
      }
      if (values.v3) {
        console.log(
          JSON.stringify(
            await client.listCampaignTermsV3({
              campaignId: values.campaign ?? splitCsv(values.campaigns)[0],
              locale: values.locale,
              contentSearch: values.search,
              refresh: values.refresh,
            }),
            null,
            2
          )
        );
        return;
      }
      const cids = splitCsv(values.campaigns ?? values.campaign);
      if (!cids.length) {
        throw new PartnerizeError(
          "Pass --campaigns <id1,id2>, --v3 [--terms-id <id>], or --custom-terms-id <id>.",
          { category: "USAGE", code: "MISSING_TERMS_TARGET" }
        );
      }
      console.log(
        JSON.stringify(
          await client.getCombinedCampaignTermsV2({
            publisherId: target.publisherId,
            campaignIds: cids,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "yield") {
      if (!values.campaign) {
        throw new PartnerizeError("Pass --campaign <campaignId>.", {
          category: "USAGE",
          code: "MISSING_CAMPAIGN",
        });
      }
      console.log(
        JSON.stringify(
          await client.getCampaignYieldProfile({
            publisherId: target.publisherId,
            campaignId: values.campaign,
            includeAllBreakdowns: values.all,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "vouchers") {
      if (!values.campaign) {
        throw new PartnerizeError("Pass --campaign <campaignId>.", {
          category: "USAGE",
          code: "MISSING_CAMPAIGN",
        });
      }
      console.log(
        JSON.stringify(
          await client.listCampaignVouchers({
            publisherId: target.publisherId,
            campaignId: values.campaign,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "feeds") {
      console.log(
        JSON.stringify(
          await client.listProductFeeds({
            publisherId: target.publisherId,
            campaignId: values.campaign,
            activeOnly: true,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "analytics") {
      if (!values.start || !values.end) {
        throw new PartnerizeError("Pass --start YYYY-MM-DD and --end YYYY-MM-DD for pz analytics.", {
          category: "USAGE",
          code: "MISSING_DATE_RANGE",
        });
      }
      const dataSource = (values.source as "clicks" | "conversions" | "impressions") ?? "conversions";
      const endpoint = (values.endpoint as "count" | "explode" | "timeseries" | "filter") ?? "explode";
      const groupBy = splitCsv(values.group);
      const metrics = splitCsv(values.metrics);
      const filterBy = parseAnalyticsFilterArg(values.filter);
      const orderBy = parseAnalyticsOrderArg(values.order);
      const zerofill = parseStrictBoolean("--zerofill", values.zerofill);

      console.log(
        JSON.stringify(
          await client.queryAnalyticsV3({
            publisherId: target.publisherId,
            dataSource,
            endpoint,
            dateTimeRanges: [{ start: values.start, end: values.end }],
            groupBy:
              groupBy.length > 0
                ? groupBy
                : endpoint === "explode" || endpoint === "filter"
                  ? ["campaign"]
                  : undefined,
            metrics: metrics.length ? metrics : undefined,
            filterBy,
            orderBy,
            intervalPeriod: values.interval,
            intervalField: values["interval-field"],
            outputCurrency: values.currency,
            timezone: values.timezone,
            zerofill,
            top: parseStrictNumber("--top", values.top) ?? 50,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "conversions") {
      const statuses = splitCsv(values.status ?? values.state) as Array<"approved" | "pending" | "rejected">;
      console.log(
        JSON.stringify(
          await client.getConversionsReport({
            publisherId: target.publisherId,
            startDate: values.start,
            endDate: values.end,
            statuses: statuses.length ? statuses : undefined,
            currencies: values.currency ? splitCsv(values.currency) : undefined,
            campaignIds: values.campaign ? splitCsv(values.campaign) : undefined,
            pubrefs: values.pubref ? splitCsv(values.pubref) : undefined,
            timezone: values.timezone,
            cursorId: values.cursor,
            limit: parseStrictNumber("--limit", values.limit) ?? 100,
            offset: parseStrictNumber("--offset", values.offset),
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "conversions:export") {
      const outResult = await client.exportConversionItemsCsv({
        publisherId: target.publisherId,
        startDate: values.start,
        endDate: values.end,
        currencies: values.currency ? splitCsv(values.currency) : undefined,
        conversionId: values["conversion-id"],
        conversionReference: values["order-ref"] ?? values.order,
        timezone: values.timezone,
        limit: parseStrictNumber("--limit", values.limit),
        parseRows: !values.raw && !values.out,
      });
      if (values.out && "csv" in outResult && typeof outResult.csv === "string") {
        writeFileSync(values.out, outResult.csv, { encoding: "utf8", mode: 0o600 });
        console.log(
          JSON.stringify(
            { written: values.out, publisherId: outResult.publisherId, rowCount: outResult.rowCount },
            null,
            2
          )
        );
        return;
      }
      if (values.raw && "csv" in outResult && typeof outResult.csv === "string") {
        process.stdout.write(outResult.csv);
        return;
      }
      console.log(JSON.stringify(outResult, null, 2));
      return;
    }

    if (cmd === "tq:scan") {
      console.log(
        JSON.stringify(
          await client.scanRejectedDisputeCandidates({
            publisherId: target.publisherId,
            startDate: values.start,
            endDate: values.end,
            currencies: values.currency ? splitCsv(values.currency) : undefined,
            minCommissionValue: parseStrictNumber("--min-commission", values["min-commission"]) ?? 0,
            maxPages: parseStrictNumber("--max-pages", values["max-pages"]),
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "tq:list") {
      console.log(
        JSON.stringify(
          await client.listTransactionQueries({
            publisherId: target.publisherId,
            currentState: values.state as "pending" | "approved" | "rejected" | undefined,
            transactionQueryType: values.type as TransactionQueryType | undefined,
            campaignId: values.campaign,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "financials") {
      if (values["payment-details"]) {
        console.log(
          JSON.stringify(
            await client.listPaymentDetails({
              publisherId: target.publisherId,
              refresh: values.refresh,
            }),
            null,
            2
          )
        );
        return;
      }
      if (values.selfbills || values["selfbill-id"]) {
        console.log(
          JSON.stringify(
            await client.listSelfbills({
              publisherId: target.publisherId,
              selfbillId: values["selfbill-id"],
              startDate: values.start,
              endDate: values.end,
              currency: values.currency,
              refresh: values.refresh,
            }),
            null,
            2
          )
        );
        return;
      }
      console.log(
        JSON.stringify(
          await client.getFinancialSnapshot({ publisherId: target.publisherId, refresh: values.refresh }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "links") {
      console.log(
        JSON.stringify(
          await client.listTrackingLinks({
            publisherId: target.publisherId,
            linkId: values.link,
            limit: parseStrictNumber("--limit", values.limit) ?? 50,
            offset: parseStrictNumber("--offset", values.offset) ?? 0,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "websites") {
      console.log(
        JSON.stringify(
          await client.listPartnerWebsites({
            publisherId: target.publisherId,
            websiteId: values.website,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "tags") {
      console.log(
        JSON.stringify(
          await client.listPartnerizeTags({
            publisherId: target.publisherId,
            tagId: values.tag,
            listCatalogFeatures: values.catalog,
            withFeatures: true,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    // --- WRITE COMMANDS ---
    if (cmd === "links:create") {
      if (!values.campaign) {
        throw new PartnerizeError("Pass --campaign <id> [--url <https://...>].", {
          category: "USAGE",
          code: "MISSING_CAMPAIGN",
        });
      }
      const pubref = formatPubref(target.pubrefPrefix, values.pubref);
      console.log(
        JSON.stringify(
          await client.createTrackingLink({
            publisherId: target.publisherId,
            campaignId: values.campaign,
            destinationUrl: values.url,
            description: values.desc,
            params: pubref ? [{ key: "pubref", value: pubref }] : undefined,
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "links:update") {
      if (!values.link) {
        throw new PartnerizeError("Pass --link <linkId>.", {
          category: "USAGE",
          code: "MISSING_LINK_ID",
        });
      }
      const pubref =
        values.pubref !== undefined ? formatPubref(target.pubrefPrefix, values.pubref) : undefined;
      console.log(
        JSON.stringify(
          await client.updateTrackingLink({
            publisherId: target.publisherId,
            linkId: values.link,
            campaignId: values.campaign,
            destinationUrl: values.url,
            description: values.desc,
            params: pubref ? [{ key: "pubref", value: pubref }] : undefined,
            active: parseStrictBoolean("--active", values.active),
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "campaigns:apply") {
      const tokens = splitCsv(values.campaigns);
      if (!tokens.length) {
        throw new PartnerizeError("Pass --campaigns <campaignId[:advertiserId],...>.", {
          category: "USAGE",
          code: "MISSING_CAMPAIGNS",
        });
      }
      const requests = tokens.map((tok) => {
        const [campId, advId] = tok.split(":");
        return { campaignId: campId ?? "", advertiserId: advId || undefined };
      });
      console.log(
        JSON.stringify(
          await client.createCampaignRequests({
            publisherId: target.publisherId,
            requests,
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "invitations:accept" || cmd === "invitations:decline") {
      const campaignIds = splitCsv(values.campaigns);
      if (!campaignIds.length) {
        throw new PartnerizeError("Pass --campaigns <campId1,campId2>.", {
          category: "USAGE",
          code: "MISSING_CAMPAIGNS",
        });
      }
      console.log(
        JSON.stringify(
          await client.respondToInvitations({
            publisherId: target.publisherId,
            action: cmd === "invitations:accept" ? "accept" : "decline",
            campaignIds,
            dryRun: values["dry-run"],
            confirm: values.confirm,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "terms:ack") {
      if (!values["terms-id"]) {
        throw new PartnerizeError("Pass --terms-id <campaignTermsAndConditionsId>.", {
          category: "USAGE",
          code: "MISSING_TERMS_ID",
        });
      }
      console.log(
        JSON.stringify(
          await client.acknowledgeCampaignTermsV3({
            publisherId: target.publisherId,
            campaignTermsAndConditionsId: values["terms-id"],
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "tq:create") {
      const orderRef = values["order-ref"] ?? values.order;
      const tqType = values.type as TransactionQueryType | undefined;
      if (!values.camref || !tqType || !orderRef) {
        throw new PartnerizeError(
          "Required: --camref <ref> --type untracked|incorrect_commission|declined --order <conversionReference>",
          { category: "USAGE", code: "MISSING_TQ_FIELDS" }
        );
      }
      // Enforce shared Zod validation (catches NaN, missing untracked fields, bad date formats, etc.)
      const parsedItem = TqItemSchema.parse({
        camref: values.camref,
        transactionQueryType: tqType,
        conversionReference: orderRef,
        conversionDateTime: values.date,
        conversionValue: parseStrictNumber("--value", values.value),
        conversionCurrency: values.currency,
        expectedCommission: parseStrictNumber("--expected", values.expected),
        publisherReference: formatPubref(target.pubrefPrefix, values.pubref),
        notes: values.notes,
      });

      console.log(
        JSON.stringify(
          await client.createTransactionQueries({
            publisherId: target.publisherId,
            queries: [parsedItem],
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "tq:delete") {
      if (!values.id) {
        throw new PartnerizeError("Pass --id <transactionQueryId> --confirm.", {
          category: "USAGE",
          code: "MISSING_TQ_ID",
        });
      }
      console.log(
        JSON.stringify(
          await client.deleteTransactionQuery({
            publisherId: target.publisherId,
            transactionQueryId: values.id,
            dryRun: values["dry-run"],
            confirm: values.confirm,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "sites:sync") {
      console.log(
        JSON.stringify(
          await client.syncLocalSitesRegistry({
            publisherId: target.publisherId,
            targetFile: values.file,
            dryRun: values["dry-run"],
            refresh: true,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "websites:create") {
      const websiteType = parseStrictNumber("--website-type", values["website-type"]);
      const websiteVertical = parseStrictNumber("--vertical", values.vertical);
      const primary =
        values.primary === "y" || values.primary === "n" ? values.primary : undefined;

      const batchInputs: OnboardWebsiteInput[] = [];
      if (values.file) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(resolve(values.file), "utf8"));
        } catch (err) {
          throw new PartnerizeError(
            `Failed to read JSON file '${values.file}': ${err instanceof Error ? err.message : String(err)}`,
            { category: "USAGE", code: "INVALID_BATCH_FILE" }
          );
        }
        const arr = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).websites)
            ? ((parsed as Record<string, unknown>).websites as unknown[])
            : null;
        if (!arr || arr.length === 0) {
          throw new PartnerizeError(
            "Batch file must contain a non-empty JSON array (or { websites: [...] }).",
            { category: "USAGE", code: "INVALID_BATCH_FILE" }
          );
        }
        for (const item of arr) {
          if (typeof item === "string") {
            batchInputs.push({
              websiteUrl: item,
              websiteCountry: values.country?.toUpperCase(),
              websiteType,
              websiteVertical,
              active: "y",
            });
          } else if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            const u =
              (typeof rec.websiteUrl === "string" ? rec.websiteUrl : null) ??
              (typeof rec.website_url === "string" ? rec.website_url : null) ??
              (typeof rec.url === "string" ? rec.url : null);
            if (!u) {
              throw new PartnerizeError("Each website entry in --file must include websiteUrl or url.", {
                category: "USAGE",
                code: "INVALID_BATCH_FILE",
              });
            }
            batchInputs.push({
              websiteUrl: u,
              websiteName:
                typeof rec.websiteName === "string"
                  ? rec.websiteName
                  : typeof rec.website_name === "string"
                    ? rec.website_name
                    : typeof rec.name === "string"
                      ? rec.name
                      : undefined,
              description: typeof rec.description === "string" ? rec.description : undefined,
              websiteCountry:
                typeof rec.websiteCountry === "string"
                  ? rec.websiteCountry.toUpperCase()
                  : typeof rec.website_country === "string"
                    ? rec.website_country.toUpperCase()
                    : values.country?.toUpperCase(),
              websiteType:
                typeof rec.websiteType === "number"
                  ? rec.websiteType
                  : typeof rec.website_type === "number"
                    ? rec.website_type
                    : websiteType,
              websiteVertical:
                typeof rec.websiteVertical === "number"
                  ? rec.websiteVertical
                  : typeof rec.website_vertical === "number"
                    ? rec.website_vertical
                    : websiteVertical,
              alias: typeof rec.alias === "string" ? rec.alias : undefined,
              pubrefPrefix:
                typeof rec.pubrefPrefix === "string"
                  ? rec.pubrefPrefix
                  : typeof rec.prefix === "string"
                    ? rec.prefix
                    : undefined,
              active: "y",
            });
          }
        }
      } else if (values.urls) {
        for (const u of splitCsv(values.urls)) {
          batchInputs.push({
            websiteUrl: u,
            websiteCountry: values.country?.toUpperCase(),
            websiteType,
            websiteVertical,
            active: "y",
          });
        }
      } else if (values.url) {
        batchInputs.push({
          websiteUrl: values.url,
          websiteName: values.name ?? null,
          ...(values.desc ? { description: values.desc } : {}),
          websiteCountry: values.country?.toUpperCase(),
          websiteType,
          websiteVertical,
          primary,
          alias: values.alias,
          pubrefPrefix: values.prefix,
          active: "y",
        });
      } else {
        throw new PartnerizeError("Pass --url <https://...>, --urls <u1,u2,...>, or --file <sites.json>.", {
          category: "USAGE",
          code: "MISSING_URL",
        });
      }

      console.log(
        JSON.stringify(
          await client.onboardPartnerWebsites({
            publisherId: target.publisherId,
            websites: batchInputs,
            validateFirst: values.validate,
            skipExisting: !values["no-skip-existing"],
            syncSites: values["sync-sites"],
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "websites:update") {
      if (!values.website) {
        throw new PartnerizeError("Pass --website <websiteId>.", {
          category: "USAGE",
          code: "MISSING_WEBSITE_ID",
        });
      }
      const websiteType = parseStrictNumber("--website-type", values["website-type"]);
      const websiteVertical = parseStrictNumber("--vertical", values.vertical);
      console.log(
        JSON.stringify(
          await client.mutatePartnerWebsites({
            publisherId: target.publisherId,
            action: "update",
            websites: [
              {
                website_id: values.website,
                ...(values.url ? { website_url: values.url } : {}),
                ...(values.name !== undefined ? { website_name: values.name } : {}),
                ...(values.desc !== undefined ? { description: values.desc } : {}),
                ...(values.country ? { website_country: values.country.toUpperCase() } : {}),
                ...(websiteType !== undefined ? { website_type: websiteType } : {}),
                ...(websiteVertical !== undefined ? { website_vertical: websiteVertical } : {}),
                ...(values.active !== undefined
                  ? { active: parseStrictBoolean("--active", values.active) ? "y" : "n" }
                  : {}),
              },
            ],
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "websites:delete") {
      if (!values.website) {
        throw new PartnerizeError("Pass --website <websiteId> --confirm.", {
          category: "USAGE",
          code: "MISSING_WEBSITE_ID",
        });
      }
      console.log(
        JSON.stringify(
          await client.mutatePartnerWebsites({
            publisherId: target.publisherId,
            action: "delete",
            deleteWebsiteId: values.website,
            dryRun: values["dry-run"],
            confirm: values.confirm,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "tags:create") {
      if (!values.name) {
        throw new PartnerizeError("Pass --name <tagName>.", {
          category: "USAGE",
          code: "MISSING_TAG_NAME",
        });
      }
      console.log(
        JSON.stringify(
          await client.mutatePartnerizeTag({
            publisherId: target.publisherId,
            action: "create_tag",
            name: values.name,
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "tags:update") {
      if (!values.tag) {
        throw new PartnerizeError("Pass --tag <tagId> [--name <tagName>] [--active true|false].", {
          category: "USAGE",
          code: "MISSING_TAG_ID",
        });
      }
      console.log(
        JSON.stringify(
          await client.mutatePartnerizeTag({
            publisherId: target.publisherId,
            action: "update_tag",
            tagId: values.tag,
            name: values.name,
            active: parseStrictBoolean("--active", values.active),
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "tags:delete") {
      if (!values.tag) {
        throw new PartnerizeError("Pass --tag <tagId> --confirm.", {
          category: "USAGE",
          code: "MISSING_TAG_ID",
        });
      }
      console.log(
        JSON.stringify(
          await client.mutatePartnerizeTag({
            publisherId: target.publisherId,
            action: "delete_tag",
            tagId: values.tag,
            dryRun: values["dry-run"],
            confirm: values.confirm,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "tags:enable-feature" || cmd === "tags:disable-feature") {
      if (!values.tag || !values.feature) {
        throw new PartnerizeError("Pass --tag <tagId> --feature <featureName>.", {
          category: "USAGE",
          code: "MISSING_TAG_FEATURE",
        });
      }
      let parsedConfig: Record<string, unknown> | undefined;
      if (values.config) {
        try {
          parsedConfig = JSON.parse(values.config) as Record<string, unknown>;
        } catch (err) {
          throw new PartnerizeError(
            `Invalid JSON for --config: ${err instanceof Error ? err.message : String(err)}`,
            { category: "USAGE", code: "INVALID_CONFIG_JSON" }
          );
        }
      }
      console.log(
        JSON.stringify(
          await client.mutatePartnerizeTag({
            publisherId: target.publisherId,
            action: cmd === "tags:enable-feature" ? "enable_feature" : "disable_feature",
            tagId: values.tag,
            featureName: values.feature,
            config: parsedConfig,
            dryRun: values["dry-run"],
            confirm: values.confirm,
          }),
          null,
          2
        )
      );
      return;
    }

    throw new Error(`No handler registered for '${cmd}'.`);
  } finally {
    store.close();
  }
}

runCli().catch((err: unknown) => {
  const { exitCode, payload } = toStructuredError(err);
  if (jsonErrorsEnabled) {
    console.error(JSON.stringify(payload, null, 2));
  } else {
    const hintSuffix = payload.error.hint ? `\nHint: ${payload.error.hint}` : "";
    console.error(`Error [${payload.error.code}]: ${payload.error.message}${hintSuffix}`);
  }
  process.exit(exitCode);
});
