import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import {
  PZ_ID_REGEX,
  PZ_INVITATION_ID_REGEX,
  formatPubref,
  loadSiteProfiles,
  resolvePublisherTarget,
  resolveSiteProfileOptional,
} from "./core/config.js";
import { buildPrfDeepLink } from "./core/deeplink.js";
import { toStructuredError } from "./core/errors.js";
import { PartnerizeClient } from "./core/partnerize-client.js";
import { CONVERSION_INTERVAL_FIELDS, TqItemSchema } from "./core/schemas.js";
import { PartnerizeSqliteStore } from "./core/sqlite-store.js";

export const MCP_SERVER_VERSION = "2.2.0";
const MAX_MCP_TEXT_CHARS = 50_000;

const TargetFields = {
  site: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Configured site alias from PARTNERIZE_SITES_JSON"),
  publisherId: z
    .string()
    .trim()
    .regex(PZ_ID_REGEX, "Alphanumeric Partnerize publisher_id required")
    .optional()
    .describe("Explicit Partnerize publisher_id / partner_id override (e.g. 1l1007802)"),
};

function okJson(payload: unknown) {
  const full = JSON.stringify(payload, null, 2);
  if (full.length <= MAX_MCP_TEXT_CHARS) {
    return {
      content: [{ type: "text" as const, text: full }],
    };
  }
  const truncated = full.slice(0, MAX_MCP_TEXT_CHARS);
  return {
    content: [
      {
        type: "text" as const,
        text: `${truncated}\n\n... [TRUNCATED: response was ${full.length} chars (limit ${MAX_MCP_TEXT_CHARS}). Narrow date range, lower limit/top, or use cursorId pagination.]`,
      },
    ],
  };
}

function okText(text: string) {
  if (text.length <= MAX_MCP_TEXT_CHARS) {
    return { content: [{ type: "text" as const, text }] };
  }
  return {
    content: [
      {
        type: "text" as const,
        text: `${text.slice(0, MAX_MCP_TEXT_CHARS)}\n\n... [TRUNCATED: output was ${text.length} chars (limit ${MAX_MCP_TEXT_CHARS}). Filter by date range, currency, or limit.]`,
      },
    ],
  };
}

function errorResult(err: unknown) {
  const { payload } = toStructuredError(err);
  const hintLine = payload.error.hint ? `\nHint: ${payload.error.hint}` : "";
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `[${payload.error.code}] ${payload.error.message}${hintLine}`,
      },
    ],
  };
}

export function createPartnerizeMcpServer(store: PartnerizeSqliteStore): McpServer {
  const client = new PartnerizeClient(store);

  const server = new McpServer(
    {
      name: "partnerize-kit",
      version: MCP_SERVER_VERSION,
    },
    {
      instructions:
        "Partnerize Partners API (OpenAPI 1.4.99) MCP server. Prefer pz_query_analytics_v3 for aggregated metrics/trends and pz_get_conversions_and_clicks for order-level inspection or dispute scanning. All mutating tools support dryRun=true previews logged to SQLite; destructive deletions/declines are isolated in pz_delete_or_decline and require PARTNERIZE_ALLOW_DESTRUCTIVE=true plus confirm=true.",
    }
  );

  // -------------------------------------------------------------------------
  // READ-ONLY TOOLS (10 Tools — readOnlyHint: true, destructiveHint: false)
  // -------------------------------------------------------------------------
  server.registerTool(
    "pz_status_and_audit_log",
    {
      title: "Partnerize Configuration, Rate-Limit Telemetry & Write Audit Log",
      description:
        "Returns configured portfolio site aliases, X-RateLimit-* token telemetry for REST and v3 Analytics pools, and recent SQLite mutation_log rows.",
      inputSchema: z.object({
        auditLimit: z.number().int().min(1).max(100).default(20),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        return okJson({
          version: MCP_SERVER_VERSION,
          defaultSite: process.env.PARTNERIZE_DEFAULT_SITE ?? null,
          defaultPublisherId: process.env.PARTNERIZE_DEFAULT_PUBLISHER_ID ?? null,
          writesEnabled: process.env.PARTNERIZE_ENABLE_WRITES === "true",
          destructiveAllowed: process.env.PARTNERIZE_ALLOW_DESTRUCTIVE === "true",
          sites: Array.from(loadSiteProfiles().values()),
          rateLimitTelemetry: store.getRateLimitTelemetry(),
          recentMutations: store.listMutations(input.auditLimit),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_doctor_and_diagnostics",
    {
      title: "Run Partnerize Account Health, Credentials & Payout Diagnostics",
      description:
        "Verifies API credentials against GET /user/publisher/{id}, inspects reporting_timezone, default_currency, and network_status, checks /payment_detail for suspended payout sets (banking identifiers redacted), and audits local .env / SQLite 0600 permissions.",
      inputSchema: z.object({
        ...TargetFields,
        refresh: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        return okJson(
          await client.runDoctor({
            publisherId: target.publisherId,
            refresh: input.refresh,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_list_participations",
    {
      title: "List Partner Participations, Camrefs, Campaign Details & My Brands",
      description:
        "Queries v3 Participations (/v3/partner/{id}/participations) with camref, tracking_link, promotional_countries, and agreed_latest_terms, or v1 campaign flags (tq_enabled, cookie_period, customTermsId) and v3 my-brands (blocked check).",
      inputSchema: z.object({
        ...TargetFields,
        view: z
          .enum(["participations_v3", "campaigns_v1", "my_brands_v3", "camref_csv"])
          .default("participations_v3"),
        statuses: z
          .array(z.enum(["a", "p", "r", "t"]))
          .default(["a"])
          .describe("a=approved, p=pending, r=rejected, t=invited/pending T&Cs"),
        campaignStatuses: z.array(z.enum(["a", "r"])).default(["a"]).describe("a=active, r=retired"),
        refresh: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        if (input.view === "campaigns_v1") {
          const first = input.statuses[0];
          const st = first === "p" || first === "r" ? first : "a";
          return okJson(
            await client.listCampaignsV1({
              publisherId: target.publisherId,
              status: st,
              refresh: input.refresh,
            })
          );
        }
        if (input.view === "my_brands_v3") {
          return okJson(
            await client.listMyBrandsV3({
              publisherId: target.publisherId,
              refresh: input.refresh,
            })
          );
        }
        if (input.view === "camref_csv") {
          return okText(await client.getCamrefCsv(target.publisherId));
        }
        return okJson(
          await client.listParticipationsV3({
            publisherId: target.publisherId,
            statuses: input.statuses,
            campaignStatuses: input.campaignStatuses,
            refresh: input.refresh,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_discover_brands_and_invites",
    {
      title: "Discover Partnerize Brands, Invitations & Campaign Terms",
      description:
        "Searches Brand Discovery v2 (with client-side search filtering), inspects pending Campaign Invitations v2, or reads v2/v3 Campaign Terms & Conditions, direct v3 terms by ID, v1 custom terms by ID, and acknowledgments.",
      inputSchema: z.object({
        ...TargetFields,
        mode: z
          .enum([
            "discover",
            "invitations",
            "terms_v2",
            "terms_v3",
            "terms_v3_by_id",
            "custom_terms_v1",
            "acknowledgments_v3",
          ])
          .default("discover"),
        advertiserId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        search: z.string().trim().optional(),
        campaignIds: z.array(z.string().trim().regex(PZ_ID_REGEX)).optional(),
        termsId: z
          .string()
          .trim()
          .regex(PZ_ID_REGEX)
          .optional()
          .describe("v3 campaign_terms_and_conditions_id or v1 custom_terms_id"),
        locale: z.string().trim().optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        refresh: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        if (input.mode === "terms_v3_by_id") {
          if (!input.termsId) return errorResult("Pass termsId when mode='terms_v3_by_id'.");
          return okJson(
            await client.getCampaignTermsByIdV3({
              termsId: input.termsId,
              refresh: input.refresh,
            })
          );
        }

        const target = resolvePublisherTarget(input);
        if (input.mode === "invitations") {
          return okJson(
            await client.listInvitations({
              publisherId: target.publisherId,
              refresh: input.refresh,
            })
          );
        }
        if (input.mode === "terms_v2") {
          if (!input.campaignIds?.length) return errorResult("Pass campaignIds when mode='terms_v2'.");
          return okJson(
            await client.getCombinedCampaignTermsV2({
              publisherId: target.publisherId,
              campaignIds: input.campaignIds,
              refresh: input.refresh,
            })
          );
        }
        if (input.mode === "terms_v3") {
          return okJson(
            await client.listCampaignTermsV3({
              campaignId: input.campaignIds?.[0],
              locale: input.locale,
              contentSearch: input.search,
              refresh: input.refresh,
            })
          );
        }
        if (input.mode === "custom_terms_v1") {
          if (!input.termsId) return errorResult("Pass termsId (custom_terms_id) when mode='custom_terms_v1'.");
          return okJson(
            await client.getCustomTermsV1({
              publisherId: target.publisherId,
              customTermsId: input.termsId,
              refresh: input.refresh,
            })
          );
        }
        if (input.mode === "acknowledgments_v3") {
          return okJson(
            await client.listCampaignTermAcknowledgmentsV3({
              publisherId: target.publisherId,
              termsId: input.termsId,
              refresh: input.refresh,
            })
          );
        }
        return okJson(
          await client.discoverBrands({
            publisherId: target.publisherId,
            advertiserId: input.advertiserId,
            search: input.search,
            limit: input.limit,
            offset: input.offset,
            refresh: input.refresh,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_get_campaign_yield_profile",
    {
      title: "Get Campaign Commissions, Attribution, Vouchers, Creatives & Feeds",
      description:
        "Retrieves v2 active/default/rule/promotional/tiered/voucher commissions and attribution rules (gracefully tolerating 404/403 on optional sub-endpoints), or v1 voucher codes, creatives, product feeds, and commission groups.",
      inputSchema: z.object({
        ...TargetFields,
        assetType: z
          .enum(["yield_profile", "vouchers", "creatives", "feeds", "commission_groups"])
          .default("yield_profile"),
        campaignId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        includeAllBreakdowns: z
          .boolean()
          .default(false)
          .describe("Fetch default, campaign, promo, tier & voucher sub-endpoints"),
        atDateTime: z.string().trim().optional().describe("Optional ISO-8601 timestamp for active commissions"),
        activeOnly: z.boolean().default(true),
        refresh: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        if (input.assetType === "feeds") {
          return okJson(
            await client.listProductFeeds({
              publisherId: target.publisherId,
              campaignId: input.campaignId,
              activeOnly: input.activeOnly,
              refresh: input.refresh,
            })
          );
        }
        if (input.assetType === "commission_groups") {
          return okJson(
            await client.listCommissionGroups({
              publisherId: target.publisherId,
              refresh: input.refresh,
            })
          );
        }
        if (input.assetType === "creatives") {
          return okJson(
            await client.listCampaignCreatives({
              publisherId: target.publisherId,
              campaignId: input.campaignId,
              activeOnly: input.activeOnly,
              refresh: input.refresh,
            })
          );
        }
        if (!input.campaignId) {
          return errorResult(`campaignId is required for assetType='${input.assetType}'.`);
        }
        if (input.assetType === "vouchers") {
          return okJson(
            await client.listCampaignVouchers({
              publisherId: target.publisherId,
              campaignId: input.campaignId,
              refresh: input.refresh,
            })
          );
        }
        return okJson(
          await client.getCampaignYieldProfile({
            publisherId: target.publisherId,
            campaignId: input.campaignId,
            atDateTime: input.atDateTime,
            includeAllBreakdowns: input.includeAllBreakdowns,
            refresh: input.refresh,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_query_analytics_v3",
    {
      title: "Query Partnerize v3 Analytics OLAP Engine (Clicks, Conversions, Impressions)",
      description:
        "Runs v3 Analytics queries (/v3/partner/analytics/{dataSource}/{endpoint}) with token-cost-aware rate limiting, strict schema enforcement (clicks/impressions allow only 'date_time' for intervalField/range field), live FX output_currency, period comparisons, and zero-filled timeseries.",
      inputSchema: z
        .object({
          ...TargetFields,
          dataSource: z.enum(["conversions", "clicks", "impressions"]).default("conversions"),
          endpoint: z.enum(["count", "explode", "timeseries", "filter"]).default("explode"),
          dateTimeRanges: z
            .array(
              z.object({
                start: z.string().trim().min(10).describe("YYYY-MM-DD or ISO-8601 date-time"),
                end: z.string().trim().min(10).describe("YYYY-MM-DD or ISO-8601 date-time"),
                field: z.enum(CONVERSION_INTERVAL_FIELDS).optional(),
              })
            )
            .min(1),
          comparisonDateTimeRanges: z
            .array(
              z.object({
                start: z.string().trim().min(10),
                end: z.string().trim().min(10),
                field: z.enum(CONVERSION_INTERVAL_FIELDS).optional(),
              })
            )
            .optional(),
          includeComparisonPercentageChange: z.boolean().optional(),
          metrics: z.array(z.string().trim().min(1)).optional(),
          groupBy: z
            .array(z.string().trim().min(1))
            .optional()
            .describe("Required for explode and filter (e.g. ['campaign', 'publisher_reference'])"),
          filterBy: z
            .array(
              z.object({
                field: z.string().trim().min(1),
                value: z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]),
                operator: z
                  .enum([
                    "EQUALS",
                    "STARTS_WITH",
                    "ENDS_WITH",
                    "CONTAINS",
                    "SEARCH",
                    "GREATER_THAN",
                    "GREATER_THAN_OR_EQUALS",
                    "LESS_THAN",
                    "LESS_THAN_OR_EQUALS",
                  ])
                  .optional(),
                not: z.boolean().optional(),
              })
            )
            .optional(),
          orderBy: z
            .array(
              z.object({
                field: z.string().trim().min(1),
                direction: z.enum(["ASCENDING", "DESCENDING"]),
              })
            )
            .optional(),
          intervalPeriod: z.string().trim().optional().describe("ISO-8601 duration, e.g. P1D, P1W, P1M, PT1H"),
          intervalField: z
            .enum(CONVERSION_INTERVAL_FIELDS)
            .optional()
            .describe("For clicks/impressions, only 'date_time' is permitted."),
          outputCurrency: z
            .string()
            .trim()
            .length(3)
            .optional()
            .describe("ISO-4217 currency for conversions (e.g. EUR, USD, GBP)"),
          timezone: z.string().trim().optional().describe("e.g. CET, UTC, Europe/London"),
          top: z.number().int().min(1).max(50000).default(100),
          includeTotalRowCount: z.boolean().default(false),
          zerofill: z.boolean().optional(),
          refresh: z.boolean().default(false),
        })
        .superRefine((val, ctx) => {
          if (val.dataSource !== "conversions") {
            if (val.intervalField && val.intervalField !== "date_time") {
              ctx.addIssue({
                code: "custom",
                message: `intervalField '${val.intervalField}' is only valid for dataSource='conversions'. Use 'date_time' for '${val.dataSource}'.`,
              });
            }
            for (const r of [...val.dateTimeRanges, ...(val.comparisonDateTimeRanges ?? [])]) {
              if (r.field && r.field !== "date_time") {
                ctx.addIssue({
                  code: "custom",
                  message: `dateTimeRanges[].field '${r.field}' is only valid for dataSource='conversions'. Use 'date_time' for '${val.dataSource}'.`,
                });
              }
            }
          }
        }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        return okJson(
          await client.queryAnalyticsV3({
            publisherId: target.publisherId,
            dataSource: input.dataSource,
            endpoint: input.endpoint,
            dateTimeRanges: input.dateTimeRanges,
            comparisonDateTimeRanges: input.comparisonDateTimeRanges,
            includeComparisonPercentageChange: input.includeComparisonPercentageChange,
            metrics: input.metrics,
            groupBy: input.groupBy,
            filterBy: input.filterBy,
            orderBy: input.orderBy,
            intervalPeriod: input.intervalPeriod,
            intervalField: input.intervalField,
            outputCurrency: input.outputCurrency,
            timezone: input.timezone,
            top: input.top,
            includeTotalRowCount: input.includeTotalRowCount,
            zerofill: input.zerofill,
            refresh: input.refresh,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_get_conversions_and_clicks",
    {
      title: "Get Granular v1 Conversions, Item CSV Exports, Clicks, TQs & Dispute Candidates",
      description:
        "Fetches cursor-paginated conversions (with currency-grouped batchSumByCurrency), item-level travel CSV exports (/reporting/export/export/conversion_item.csv), click logs, filed Transaction Queries, or multi-page dispute candidate scans with zeroed-commission recovery.",
      inputSchema: z.object({
        ...TargetFields,
        mode: z
          .enum([
            "conversions",
            "export_conversion_items_csv",
            "scan_dispute_candidates",
            "transaction_queries",
            "clicks",
          ])
          .default("conversions"),
        startDate: z.string().trim().optional().describe("Defaults to 30 days ago UTC if omitted"),
        endDate: z.string().trim().optional(),
        statuses: z.array(z.enum(["approved", "pending", "rejected"])).optional(),
        currencies: z.array(z.string().trim().length(3)).optional(),
        campaignIds: z.array(z.string().trim().regex(PZ_ID_REGEX)).optional(),
        pubrefs: z.array(z.string().trim().min(1)).optional(),
        conversionId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        conversionReference: z.string().trim().min(1).optional(),
        dateType: z.enum(["conversion_time", "last_modified", "approved_at", "standard"]).optional(),
        timezone: z.string().trim().optional(),
        includePaymentInfo: z.boolean().default(false),
        minCommissionValue: z
          .number()
          .nonnegative()
          .optional()
          .describe("Minimum lost/estimated commission filter for scan_dispute_candidates"),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Max 300-row cursor pages to scan in scan_dispute_candidates"),
        cursorId: z.string().trim().optional().describe("Cursor returned in nextCursorId for high-volume paging"),
        limit: z.number().int().min(0).max(300).default(100),
        offset: z.number().int().min(0).optional(),
        parseRows: z.boolean().default(true).describe("Parse CSV rows into JSON objects for export_conversion_items_csv"),
        refresh: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        if (input.mode === "export_conversion_items_csv") {
          const exportDateType =
            input.dateType === "approved_at" || input.dateType === "standard"
              ? input.dateType
              : undefined;
          return okJson(
            await client.exportConversionItemsCsv({
              publisherId: target.publisherId,
              startDate: input.startDate,
              endDate: input.endDate,
              dateType: exportDateType,
              currencies: input.currencies,
              conversionId: input.conversionId,
              conversionReference: input.conversionReference,
              timezone: input.timezone,
              includePaymentInfo: input.includePaymentInfo,
              limit: input.limit,
              parseRows: input.parseRows,
            })
          );
        }
        if (input.mode === "scan_dispute_candidates") {
          return okJson(
            await client.scanRejectedDisputeCandidates({
              publisherId: target.publisherId,
              startDate: input.startDate,
              endDate: input.endDate,
              currencies: input.currencies,
              minCommissionValue: input.minCommissionValue,
              maxPages: input.maxPages,
              refresh: input.refresh,
            })
          );
        }
        if (input.mode === "transaction_queries") {
          return okJson(
            await client.listTransactionQueries({
              publisherId: target.publisherId,
              currentState: input.statuses?.[0],
              campaignId: input.campaignIds?.[0],
              conversionReference: input.conversionReference,
              refresh: input.refresh,
            })
          );
        }
        if (input.mode === "clicks") {
          return okJson(
            await client.getClicksReport({
              publisherId: target.publisherId,
              startDate: input.startDate,
              endDate: input.endDate,
              campaignIds: input.campaignIds,
              pubrefs: input.pubrefs,
              offset: input.offset,
              refresh: input.refresh,
            })
          );
        }
        const convDateType =
          input.dateType === "conversion_time" ||
          input.dateType === "last_modified" ||
          input.dateType === "approved_at"
            ? input.dateType
            : undefined;
        return okJson(
          await client.getConversionsReport({
            publisherId: target.publisherId,
            startDate: input.startDate,
            endDate: input.endDate,
            statuses: input.statuses,
            currencies: input.currencies,
            campaignIds: input.campaignIds,
            pubrefs: input.pubrefs,
            dateType: convDateType,
            timezone: input.timezone,
            includePaymentInfo: input.includePaymentInfo,
            cursorId: input.cursorId,
            limit: input.limit || 100,
            offset: input.offset,
            refresh: input.refresh,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_get_financials_and_selfbills",
    {
      title: "Get Partnerize Payment Summary, Balances, Self-Bills & Redacted Payment Details",
      description:
        "Returns multi-currency balances (/payment/summary, /available_commission, /payable), self-billing invoices (/selfbill), or payout detail sets (/payment_detail with bank/tax fields redacted).",
      inputSchema: z.object({
        ...TargetFields,
        view: z.enum(["snapshot", "selfbills", "payment_details"]).default("snapshot"),
        selfbillId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        startDate: z.string().trim().optional(),
        endDate: z.string().trim().optional(),
        currency: z.string().trim().length(3).optional(),
        refresh: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        if (input.view === "selfbills") {
          return okJson(
            await client.listSelfbills({
              publisherId: target.publisherId,
              selfbillId: input.selfbillId,
              startDate: input.startDate,
              endDate: input.endDate,
              currency: input.currency,
              refresh: input.refresh,
            })
          );
        }
        if (input.view === "payment_details") {
          return okJson(
            await client.listPaymentDetails({
              publisherId: target.publisherId,
              refresh: input.refresh,
            })
          );
        }
        return okJson(
          await client.getFinancialSnapshot({
            publisherId: target.publisherId,
            refresh: input.refresh,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_list_links_websites_and_tags",
    {
      title: "Inspect Tracking Links, Websites (incl. SSL Validation), Tags, Jobs & Reference Data",
      description:
        "Read-only inspector for v2 Tracking Links, v1 Partner Websites, website SSL validation (/user/publisher/website/validate), v3 Partnerize Tags & catalog features, v1 Background Jobs (with optional hypermedia.response output fetch), and v1 Reference tables.",
      inputSchema: z.object({
        ...TargetFields,
        resource: z.enum([
          "links",
          "websites",
          "validate_website",
          "tags",
          "tag_catalog_features",
          "job",
          "reference",
        ]),
        entityId: z.string().trim().regex(PZ_ID_REGEX).optional().describe("linkId, websiteId, tagId, or jobId"),
        websiteUrl: z.string().url().optional().describe("Required when resource='validate_website'"),
        includeOutput: z
          .boolean()
          .default(false)
          .describe("For resource='job', also fetch job.hypermedia.response when status='complete'"),
        referenceType: z
          .enum([
            "country",
            "currency",
            "timezone",
            "device",
            "user_context",
            "traffic_source",
            "conversion_type",
            "conversion_metric",
            "partnership_model",
            "vertical",
            "website_types",
          ])
          .optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        refresh: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      try {
        if (input.resource === "validate_website") {
          if (!input.websiteUrl) return errorResult("Pass websiteUrl when resource='validate_website'.");
          return okJson(await client.validatePartnerWebsite(input.websiteUrl));
        }
        if (input.resource === "job") {
          if (!input.entityId) return errorResult("Pass entityId=<jobId> when resource='job'.");
          return okJson(await client.getJobV1(input.entityId, { includeOutput: input.includeOutput }));
        }
        if (input.resource === "reference") {
          if (!input.referenceType) return errorResult("Pass referenceType when resource='reference'.");
          return okJson(await client.getReferenceData(input.referenceType, input.refresh));
        }
        if (input.resource === "tag_catalog_features") {
          return okJson(await client.listPartnerizeTags({ listCatalogFeatures: true, refresh: input.refresh }));
        }

        const target = resolvePublisherTarget(input);
        if (input.resource === "links") {
          return okJson(
            await client.listTrackingLinks({
              publisherId: target.publisherId,
              linkId: input.entityId,
              limit: input.limit,
              offset: input.offset,
              refresh: input.refresh,
            })
          );
        }
        if (input.resource === "websites") {
          return okJson(
            await client.listPartnerWebsites({
              publisherId: target.publisherId,
              websiteId: input.entityId,
              refresh: input.refresh,
            })
          );
        }
        return okJson(
          await client.listPartnerizeTags({
            publisherId: target.publisherId,
            tagId: input.entityId,
            withFeatures: true,
            refresh: input.refresh,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_build_prf_deeplink",
    {
      title: "Build Deterministic prf.hn Tracking Deep Link (Zero API Quota)",
      description:
        "Constructs a strictly ordered Partnerize prf.hn deep link (camref -> creativeref -> pubref -> ar -> destination). Honors PARTNERIZE_DEFAULT_SITE, rejects unknown site aliases, and auto-encodes destination URLs containing ?query or #fragment.",
      inputSchema: z.object({
        site: z.string().trim().optional(),
        camref: z.string().trim().regex(PZ_ID_REGEX).describe("Approved campaign camref"),
        destinationUrl: z.string().url().optional(),
        pubref: z.string().trim().optional(),
        creativeref: z.string().trim().regex(PZ_ID_REGEX).optional(),
        adref: z.string().trim().optional(),
        trackingDomain: z
          .string()
          .trim()
          .optional()
          .describe("Defaults to https://prf.hn or pass custom tracking_subdomain"),
        encodeDestination: z
          .boolean()
          .optional()
          .describe("Omit for auto (encodes when ?query or #fragment is present); true forces encoding; false forces raw."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const profile = resolveSiteProfileOptional(input.site);
        return okJson(
          buildPrfDeepLink({
            camref: input.camref,
            creativeref: input.creativeref,
            pubref: formatPubref(profile?.pubrefPrefix ?? null, input.pubref),
            adref: input.adref,
            destinationUrl: input.destinationUrl,
            trackingDomain: input.trackingDomain,
            encodeDestination: input.encodeDestination,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // -------------------------------------------------------------------------
  // ADDITIVE / UPDATE WRITE TOOLS (4 Tools — destructiveHint: false)
  // -------------------------------------------------------------------------
  server.registerTool(
    "pz_mutate_tracking_link",
    {
      title: "Create or Update Partnerize v2 Tracking Shortlink (Write)",
      description:
        "Creates (POST) or updates/retargets (PATCH) a Partnerize v2 managed tracking shortlink (/v2/publishers/{id}/links). Supports dryRun previews.",
      inputSchema: z.object({
        ...TargetFields,
        action: z.enum(["create", "update"]),
        linkId: z.string().trim().regex(PZ_ID_REGEX).optional().describe("Required when action='update'"),
        campaignId: z.string().trim().regex(PZ_ID_REGEX).optional().describe("Required when action='create'"),
        destinationUrl: z.string().url().optional(),
        description: z.string().trim().max(256).optional(),
        pubref: z.string().trim().optional(),
        extraParams: z.array(z.object({ key: z.string().min(1), value: z.string().min(1) })).optional(),
        active: z.boolean().optional(),
        dryRun: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        const paramsList = input.extraParams ? [...input.extraParams] : [];
        const effectivePubref =
          input.action === "create" || input.pubref !== undefined
            ? formatPubref(target.pubrefPrefix, input.pubref)
            : undefined;
        if (effectivePubref && !paramsList.some((p) => p.key === "pubref")) {
          paramsList.unshift({ key: "pubref", value: effectivePubref });
        }

        if (input.action === "create") {
          if (!input.campaignId) return errorResult("campaignId is required when action='create'.");
          return okJson(
            await client.createTrackingLink({
              publisherId: target.publisherId,
              campaignId: input.campaignId,
              destinationUrl: input.destinationUrl,
              description: input.description,
              params: paramsList.length > 0 ? paramsList : undefined,
              active: input.active ?? true,
              dryRun: input.dryRun,
            })
          );
        }

        if (!input.linkId) return errorResult("linkId is required when action='update'.");
        return okJson(
          await client.updateTrackingLink({
            publisherId: target.publisherId,
            linkId: input.linkId,
            campaignId: input.campaignId,
            destinationUrl: input.destinationUrl,
            description: input.description,
            params: paramsList.length > 0 ? paramsList : undefined,
            active: input.active,
            dryRun: input.dryRun,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_onboard_campaigns_and_terms",
    {
      title: "Apply to Campaigns, Accept Invitations, or Acknowledge v3 Terms (Additive Write)",
      description:
        "Additive onboarding writes: submits v2 Campaign Requests ({ campaign_requests: [{ advertiser_id, campaign_id }] }), accepts v2 Invitations ({ campaign_ids }), or acknowledges v3 Campaign Terms & Conditions. Defaults to dryRun=true. For declining invitations, use pz_delete_or_decline.",
      inputSchema: z.object({
        ...TargetFields,
        operation: z.enum(["apply_campaigns", "accept_invitations", "acknowledge_terms_v3"]),
        campaignRequests: z
          .array(
            z.object({
              campaignId: z.string().trim().regex(PZ_ID_REGEX),
              advertiserId: z
                .string()
                .trim()
                .regex(PZ_ID_REGEX)
                .optional()
                .describe("Auto-resolved from paginated Discovery v2 if omitted"),
            })
          )
          .optional(),
        campaignIds: z
          .array(z.string().trim().regex(PZ_INVITATION_ID_REGEX))
          .optional()
          .describe("Campaign / invitation IDs for accept_invitations"),
        campaignTermsAndConditionsId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        dryRun: z
          .boolean()
          .default(true)
          .describe("Defaults to true so brand applications/terms can be verified before live dispatch"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);

        if (input.operation === "apply_campaigns") {
          if (!input.campaignRequests?.length) {
            return errorResult("Pass campaignRequests when operation='apply_campaigns'.");
          }
          return okJson(
            await client.createCampaignRequests({
              publisherId: target.publisherId,
              requests: input.campaignRequests,
              dryRun: input.dryRun,
            })
          );
        }

        if (input.operation === "acknowledge_terms_v3") {
          if (!input.campaignTermsAndConditionsId) {
            return errorResult("Pass campaignTermsAndConditionsId when operation='acknowledge_terms_v3'.");
          }
          return okJson(
            await client.acknowledgeCampaignTermsV3({
              publisherId: target.publisherId,
              campaignTermsAndConditionsId: input.campaignTermsAndConditionsId,
              dryRun: input.dryRun,
            })
          );
        }

        if (!input.campaignIds?.length) return errorResult("Pass campaignIds for accept_invitations.");
        return okJson(
          await client.respondToInvitations({
            publisherId: target.publisherId,
            action: "accept",
            campaignIds: input.campaignIds,
            dryRun: input.dryRun,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_mutate_transaction_queries",
    {
      title: "Create Partnerize Transaction Queries for Commission Recovery (Additive Write)",
      description:
        "Creates batch Transaction Queries (/user/publisher/{id}/tq/create) using validated transaction_query_type ('untracked' | 'incorrect_commission' | 'declined'). Defaults to dryRun=true. To delete a TQ, use pz_delete_or_decline.",
      inputSchema: z.object({
        ...TargetFields,
        queries: z.array(TqItemSchema).min(1).max(25),
        dryRun: z.boolean().default(true).describe("Defaults to true; set false to dispatch live commission dispute"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        return okJson(
          await client.createTransactionQueries({
            publisherId: target.publisherId,
            queries: input.queries,
            dryRun: input.dryRun,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_mutate_websites_and_tags",
    {
      title: "Onboard/Update Partner Websites, Sync Local Site Registry & Manage v3 Tags (Write)",
      description:
        "Creates/onboards one or many Partner Websites (with optional SSL pre-validation, duplicate skipping, and local PARTNERIZE_SITES_FILE/.env sync), updates websites (fetch-then-merge preserves existing metadata), syncs live Partnerize websites into the local site registry, or creates/updates Partnerize v3 Tags and enables Tag Features ({ name, config }). For SSL validation use pz_list_links_websites_and_tags; for deletions/disables use pz_delete_or_decline.",
      inputSchema: z.object({
        ...TargetFields,
        operation: z.enum([
          "create_website",
          "onboard_websites",
          "update_website",
          "sync_sites_registry",
          "create_tag",
          "update_tag",
          "enable_tag_feature",
        ]),
        websiteUrl: z.string().url().optional(),
        websiteId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        websiteName: z.string().trim().optional(),
        websiteDescription: z.string().trim().optional(),
        websiteCountry: z.string().trim().length(2).optional(),
        websiteType: z.number().int().positive().optional(),
        websiteVertical: z.number().int().positive().optional(),
        websitePrimary: z.enum(["y", "n"]).optional(),
        alias: z.string().trim().min(1).optional().describe("Optional local site alias override"),
        pubrefPrefix: z
          .string()
          .trim()
          .regex(/^[a-zA-Z0-9_-]{1,32}$/)
          .optional()
          .describe("Optional local pubrefPrefix override"),
        websites: z
          .array(
            z.object({
              websiteUrl: z.string().url(),
              websiteName: z.string().trim().optional(),
              description: z.string().trim().optional(),
              websiteCountry: z.string().trim().length(2).optional(),
              websiteType: z.number().int().positive().optional(),
              websiteVertical: z.number().int().positive().optional(),
              active: z.enum(["y", "n"]).optional(),
              primary: z.enum(["y", "n"]).optional(),
              alias: z.string().trim().min(1).optional(),
              pubrefPrefix: z
                .string()
                .trim()
                .regex(/^[a-zA-Z0-9_-]{1,32}$/)
                .optional(),
            })
          )
          .min(1)
          .max(100)
          .optional()
          .describe("Batch website list for operation='onboard_websites'"),
        validateFirst: z
          .boolean()
          .default(false)
          .describe("Pre-check each URL via POST /user/publisher/website/validate before creating"),
        skipExisting: z
          .boolean()
          .default(true)
          .describe("Skip domains already registered on the publisher account during onboard_websites"),
        syncSites: z
          .boolean()
          .default(false)
          .describe("After creating websites, sync live Partnerize websites into PARTNERIZE_SITES_FILE (or .env)"),
        tagId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        tagName: z.string().trim().min(1).max(255).optional(),
        tagActive: z.boolean().optional(),
        featureName: z.string().trim().min(1).optional(),
        featureConfig: z.record(z.string(), z.unknown()).optional(),
        dryRun: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);

        if (input.operation === "sync_sites_registry") {
          return okJson(
            await client.syncLocalSitesRegistry({
              publisherId: target.publisherId,
              dryRun: input.dryRun,
              refresh: true,
            })
          );
        }

        if (input.operation === "onboard_websites") {
          if (!input.websites?.length) {
            return errorResult("Pass websites[] when operation='onboard_websites'.");
          }
          return okJson(
            await client.onboardPartnerWebsites({
              publisherId: target.publisherId,
              websites: input.websites,
              validateFirst: input.validateFirst,
              skipExisting: input.skipExisting,
              syncSites: input.syncSites,
              dryRun: input.dryRun,
            })
          );
        }

        if (input.operation === "create_website") {
          if (!input.websiteUrl) {
            return errorResult("websiteUrl is required for create_website.");
          }
          if (input.validateFirst || input.syncSites) {
            return okJson(
              await client.onboardPartnerWebsites({
                publisherId: target.publisherId,
                websites: [
                  {
                    websiteUrl: input.websiteUrl,
                    websiteName: input.websiteName,
                    description: input.websiteDescription,
                    websiteCountry: input.websiteCountry,
                    websiteType: input.websiteType,
                    websiteVertical: input.websiteVertical,
                    primary: input.websitePrimary,
                    alias: input.alias,
                    pubrefPrefix: input.pubrefPrefix,
                    active: "y",
                  },
                ],
                validateFirst: input.validateFirst,
                skipExisting: input.skipExisting,
                syncSites: input.syncSites,
                dryRun: input.dryRun,
              })
            );
          }
          return okJson(
            await client.mutatePartnerWebsites({
              publisherId: target.publisherId,
              action: "create",
              websites: [
                {
                  website_url: input.websiteUrl,
                  ...(input.websiteName !== undefined ? { website_name: input.websiteName } : {}),
                  ...(input.websiteDescription !== undefined ? { description: input.websiteDescription } : {}),
                  ...(input.websiteCountry ? { website_country: input.websiteCountry.toUpperCase() } : {}),
                  ...(input.websiteType !== undefined ? { website_type: input.websiteType } : {}),
                  ...(input.websiteVertical !== undefined ? { website_vertical: input.websiteVertical } : {}),
                  ...(input.websitePrimary ? { primary: input.websitePrimary } : {}),
                  active: "y",
                },
              ],
              dryRun: input.dryRun,
            })
          );
        }

        if (input.operation === "update_website") {
          if (!input.websiteId) {
            return errorResult("websiteId is required for update_website.");
          }

          return okJson(
            await client.mutatePartnerWebsites({
              publisherId: target.publisherId,
              action: "update",
              websites: [
                {
                  website_id: input.websiteId,
                  ...(input.websiteUrl ? { website_url: input.websiteUrl } : {}),
                  ...(input.websiteName !== undefined ? { website_name: input.websiteName } : {}),
                  ...(input.websiteDescription !== undefined ? { description: input.websiteDescription } : {}),
                  ...(input.websiteCountry ? { website_country: input.websiteCountry.toUpperCase() } : {}),
                  ...(input.websiteType !== undefined ? { website_type: input.websiteType } : {}),
                  ...(input.websiteVertical !== undefined ? { website_vertical: input.websiteVertical } : {}),
                  ...(input.websitePrimary ? { primary: input.websitePrimary } : {}),
                },
              ],
              dryRun: input.dryRun,
            })
          );
        }

        const tagActionMap = {
          create_tag: "create_tag",
          update_tag: "update_tag",
          enable_tag_feature: "enable_feature",
        } as const;

        return okJson(
          await client.mutatePartnerizeTag({
            publisherId: target.publisherId,
            action: tagActionMap[input.operation],
            name: input.tagName,
            active: input.tagActive,
            tagId: input.tagId,
            featureName: input.featureName,
            config: input.featureConfig,
            dryRun: input.dryRun,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // -------------------------------------------------------------------------
  // DESTRUCTIVE TOOL (1 Isolated Tool — destructiveHint: true)
  // -------------------------------------------------------------------------
  server.registerTool(
    "pz_delete_or_decline",
    {
      title: "Delete Partnerize Resources or Decline Invitations (Destructive)",
      description:
        "Isolated destructive operations: decline_invitations, delete_tq, delete_website, delete_tag, or disable_tag_feature. Defaults to dryRun=true. Live execution requires PARTNERIZE_ENABLE_WRITES=true, PARTNERIZE_ALLOW_DESTRUCTIVE=true, and confirm=true.",
      inputSchema: z.object({
        ...TargetFields,
        operation: z.enum([
          "decline_invitations",
          "delete_tq",
          "delete_website",
          "delete_tag",
          "disable_tag_feature",
        ]),
        campaignIds: z
          .array(z.string().trim().regex(PZ_INVITATION_ID_REGEX))
          .optional()
          .describe("Required for decline_invitations"),
        transactionQueryId: z
          .string()
          .trim()
          .regex(PZ_ID_REGEX)
          .optional()
          .describe("Required for delete_tq"),
        websiteId: z.string().trim().regex(PZ_ID_REGEX).optional().describe("Required for delete_website"),
        tagId: z
          .string()
          .trim()
          .regex(PZ_ID_REGEX)
          .optional()
          .describe("Required for delete_tag and disable_tag_feature"),
        featureName: z.string().trim().min(1).optional().describe("Required for disable_tag_feature"),
        dryRun: z.boolean().default(true).describe("Defaults to true so destructive actions are previewed first"),
        confirm: z.boolean().default(false).describe("Must be true for live destructive execution"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);

        if (input.operation === "decline_invitations") {
          if (!input.campaignIds?.length) return errorResult("Pass campaignIds for decline_invitations.");
          return okJson(
            await client.respondToInvitations({
              publisherId: target.publisherId,
              action: "decline",
              campaignIds: input.campaignIds,
              dryRun: input.dryRun,
              confirm: input.confirm,
            })
          );
        }

        if (input.operation === "delete_tq") {
          if (!input.transactionQueryId) return errorResult("Pass transactionQueryId for delete_tq.");
          return okJson(
            await client.deleteTransactionQuery({
              publisherId: target.publisherId,
              transactionQueryId: input.transactionQueryId,
              dryRun: input.dryRun,
              confirm: input.confirm,
            })
          );
        }

        if (input.operation === "delete_website") {
          if (!input.websiteId) return errorResult("Pass websiteId for delete_website.");
          return okJson(
            await client.mutatePartnerWebsites({
              publisherId: target.publisherId,
              action: "delete",
              deleteWebsiteId: input.websiteId,
              dryRun: input.dryRun,
              confirm: input.confirm,
            })
          );
        }

        return okJson(
          await client.mutatePartnerizeTag({
            publisherId: target.publisherId,
            action: input.operation === "delete_tag" ? "delete_tag" : "disable_feature",
            tagId: input.tagId,
            featureName: input.featureName,
            dryRun: input.dryRun,
            confirm: input.confirm,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}

export function startPartnerizeMcpStdio(): void {
  const store = new PartnerizeSqliteStore();

  const closeStore = () => {
    try {
      store.close();
    } catch {
      // already closed
    }
  };

  // Handle both StdioServerHandle and void return types defensively.
  // Never short-circuit `.finally()` on optional chaining!
  const maybeHandle = serveStdio(() => createPartnerizeMcpServer(store), {
    onerror: (err: Error) => {
      console.error(`[partnerize-mcp] ${err.message}`);
    },
  }) as unknown as { close?: () => Promise<unknown> } | undefined;

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void Promise.resolve(maybeHandle?.close?.()).finally(() => {
      closeStore();
      process.exit(0);
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("beforeExit", closeStore);
  process.once("exit", closeStore);
  process.stdin.once("close", () => {
    // Allow any buffered stdout frames to flush before exiting on stdin EOF.
    const timer = setTimeout(shutdown, 100);
    timer.unref();
  });
}
