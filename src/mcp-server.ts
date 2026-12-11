import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import {
  PZ_ID_REGEX,
  formatPubref,
  loadSiteProfiles,
  resolvePublisherTarget,
} from "./core/config.js";
import { buildPrfDeepLink } from "./core/deeplink.js";
import { PartnerizeClient } from "./core/partnerize-client.js";
import { PartnerizeSqliteStore } from "./core/sqlite-store.js";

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

const TqItemSchema = z
  .object({
    camref: z.string().trim().regex(PZ_ID_REGEX),
    transactionQueryType: z.enum(["untracked", "incorrect_commission", "declined"]),
    conversionReference: z.string().trim().min(1).max(256),
    conversionDateTime: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/, "Use 'YYYY-MM-DD HH:mm:ss'")
      .optional(),
    conversionValue: z.number().nonnegative().optional(),
    conversionCurrency: z.string().trim().length(3).optional(),
    expectedCommission: z.number().nonnegative().optional(),
    publisherReference: z.string().trim().optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .superRefine((val, ctx) => {
    // Kit-side guardrail (OpenAPI 1.4.99 item schema is empty; per-type rules
    // are not spec-published). See docs/REPORT-ANALYSIS.md.
    if (val.transactionQueryType === "untracked") {
      if (val.conversionValue === undefined) {
        ctx.addIssue({ code: "custom", message: "conversionValue is required when transactionQueryType='untracked'." });
      }
      if (val.expectedCommission === undefined) {
        ctx.addIssue({ code: "custom", message: "expectedCommission is required when transactionQueryType='untracked'." });
      }
      if (!val.conversionDateTime) {
        ctx.addIssue({ code: "custom", message: "conversionDateTime is required when transactionQueryType='untracked'." });
      }
    }
    if (val.transactionQueryType === "incorrect_commission" && val.expectedCommission === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "expectedCommission is required when transactionQueryType='incorrect_commission'.",
      });
    }
  });

function okJson(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errorResult(err: unknown) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
  };
}

export function createPartnerizeMcpServer(store: PartnerizeSqliteStore): McpServer {
  const client = new PartnerizeClient(store);

  const server = new McpServer({
    name: "partnerize-kit",
    version: "2.0.0",
  });

  // -------------------------------------------------------------------------
  // READ-ONLY TOOLS (9 Tools — Auto-Approved by MCP Clients)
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
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        return okJson({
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
    "pz_list_participations",
    {
      title: "List Partner Participations, Camrefs, Campaign Details & My Brands",
      description:
        "Queries v3 Participations (/v3/partner/{id}/participations) with camref, tracking_link, promotional_countries, and agreed_latest_terms, or v1 campaign flags (tq_enabled, cookie_period) and v3 my-brands (blocked check).",
      inputSchema: z.object({
        ...TargetFields,
        view: z.enum(["participations_v3", "campaigns_v1", "my_brands_v3", "camref_csv"]).default("participations_v3"),
        statuses: z.array(z.enum(["a", "p", "r", "t"])).default(["a"]).describe("a=approved, p=pending, r=rejected, t=invited/pending T&Cs"),
        campaignStatuses: z.array(z.enum(["a", "r"])).default(["a"]).describe("a=active, r=retired"),
        refresh: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        if (input.view === "campaigns_v1") {
          const first = input.statuses[0];
          const st = first === "p" || first === "r" ? first : "a";
          return okJson(await client.listCampaignsV1({ publisherId: target.publisherId, status: st, refresh: input.refresh }));
        }
        if (input.view === "my_brands_v3") {
          return okJson(await client.listMyBrandsV3({ publisherId: target.publisherId, refresh: input.refresh }));
        }
        if (input.view === "camref_csv") {
          return { content: [{ type: "text", text: await client.getCamrefCsv(target.publisherId) }] };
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
        "Searches Brand Discovery v2, inspects pending Campaign Invitations v2, or reads v2/v3 Campaign Terms & Conditions and acknowledgments.",
      inputSchema: z.object({
        ...TargetFields,
        mode: z.enum(["discover", "invitations", "terms_v2", "terms_v3", "acknowledgments_v3"]).default("discover"),
        advertiserId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        search: z.string().trim().optional(),
        campaignIds: z.array(z.string().trim().regex(PZ_ID_REGEX)).optional(),
        termsId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        locale: z.string().trim().optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        refresh: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        if (input.mode === "invitations") {
          return okJson(await client.listInvitations({ publisherId: target.publisherId, refresh: input.refresh }));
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
        "Retrieves v2 active/default/rule/promotional/tiered/voucher commissions and attribution rules (preferred partner, exclusive codes, split commissioning), or v1 voucher codes, creatives, product feeds, and commission groups.",
      inputSchema: z.object({
        ...TargetFields,
        assetType: z
          .enum(["yield_profile", "vouchers", "creatives", "feeds", "commission_groups"])
          .default("yield_profile"),
        campaignId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        includeAllBreakdowns: z.boolean().default(false).describe("Fetch default, campaign, promo, tier & voucher sub-endpoints"),
        atDateTime: z.string().trim().optional().describe("Optional ISO-8601 timestamp for active commissions"),
        activeOnly: z.boolean().default(true),
        refresh: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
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
          return okJson(await client.listCommissionGroups({ publisherId: target.publisherId, refresh: input.refresh }));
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
        "Runs high-speed v3 Analytics queries (/v3/partner/analytics/{dataSource}/{endpoint}) supporting multi-dimension group_by (campaign, publisher_reference, country, device, sku, voucher_code, conversion_status), live FX output_currency, period comparisons, and zero-filled timeseries.",
      inputSchema: z.object({
        ...TargetFields,
        dataSource: z.enum(["conversions", "clicks", "impressions"]).default("conversions"),
        endpoint: z.enum(["count", "explode", "timeseries", "filter"]).default("explode"),
        dateTimeRanges: z
          .array(
            z.object({
              start: z.string().trim().min(10).describe("YYYY-MM-DD or ISO-8601 date-time"),
              end: z.string().trim().min(10).describe("YYYY-MM-DD or ISO-8601 date-time"),
              field: z.string().trim().optional(),
            })
          )
          .min(1),
        comparisonDateTimeRanges: z
          .array(z.object({ start: z.string().trim().min(10), end: z.string().trim().min(10) }))
          .optional(),
        includeComparisonPercentageChange: z.boolean().optional(),
        metrics: z.array(z.string().trim().min(1)).optional(),
        groupBy: z.array(z.string().trim().min(1)).optional().describe("Required for explode and filter (e.g. ['campaign', 'publisher_reference'])"),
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
          .array(z.object({ field: z.string().trim().min(1), direction: z.enum(["ASCENDING", "DESCENDING"]) }))
          .optional(),
        intervalPeriod: z.string().trim().optional().describe("ISO-8601 duration, e.g. P1D, P1W, P1M, PT1H"),
        intervalField: z
          .enum(["date_time", "approved_at", "status_updated_at", "check_in_date", "check_out_date"])
          .optional(),
        outputCurrency: z.string().trim().length(3).optional().describe("ISO-4217 currency for conversions (e.g. EUR, USD, GBP)"),
        timezone: z.string().trim().optional().describe("e.g. CET, UTC, Europe/London"),
        top: z.number().int().min(1).max(50000).default(100),
        includeTotalRowCount: z.boolean().default(false),
        zerofill: z.boolean().optional(),
        refresh: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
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
      title: "Get Granular v1 Conversions, Clicks, Transaction Queries & Dispute Candidates",
      description:
        "Fetches cursor-paginated item-level conversions (with reject_reason and was_disputed), click logs, filed Transaction Queries, or scans rejected conversions to generate ready-to-file TQ payloads.",
      inputSchema: z.object({
        ...TargetFields,
        mode: z
          .enum(["conversions", "scan_dispute_candidates", "transaction_queries", "clicks"])
          .default("conversions"),
        startDate: z.string().trim().optional().describe("Defaults to 30 days ago UTC if omitted"),
        endDate: z.string().trim().optional(),
        statuses: z.array(z.enum(["approved", "pending", "rejected"])).optional(),
        currencies: z.array(z.string().trim().length(3)).optional(),
        campaignIds: z.array(z.string().trim().regex(PZ_ID_REGEX)).optional(),
        pubrefs: z.array(z.string().trim().min(1)).optional(),
        dateType: z.enum(["conversion_time", "last_modified", "approved_at"]).optional(),
        includePaymentInfo: z.boolean().default(false),
        minCommissionValue: z.number().nonnegative().optional().describe("Minimum lost commission filter for scan_dispute_candidates"),
        cursorId: z.string().trim().optional().describe("Cursor returned in nextCursorId for high-volume paging"),
        limit: z.number().int().min(1).max(300).default(100),
        offset: z.number().int().min(0).optional(),
        refresh: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        if (input.mode === "scan_dispute_candidates") {
          return okJson(
            await client.scanRejectedDisputeCandidates({
              publisherId: target.publisherId,
              startDate: input.startDate,
              endDate: input.endDate,
              minCommissionValue: input.minCommissionValue,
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
        return okJson(
          await client.getConversionsReport({
            publisherId: target.publisherId,
            startDate: input.startDate,
            endDate: input.endDate,
            statuses: input.statuses,
            currencies: input.currencies,
            campaignIds: input.campaignIds,
            pubrefs: input.pubrefs,
            dateType: input.dateType,
            includePaymentInfo: input.includePaymentInfo,
            cursorId: input.cursorId,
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
    "pz_get_financials_and_selfbills",
    {
      title: "Get Partnerize Payment Summary, Available Commissions, Payable & Self-Bills",
      description:
        "Returns pending/approved/confirmed/available/paid multi-currency balances (/payment/summary, /available_commission, /payable) or self-billing invoices (/selfbill).",
      inputSchema: z.object({
        ...TargetFields,
        view: z.enum(["snapshot", "selfbills"]).default("snapshot"),
        selfbillId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        startDate: z.string().trim().optional(),
        endDate: z.string().trim().optional(),
        currency: z.string().trim().length(3).optional(),
        refresh: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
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
        return okJson(await client.getFinancialSnapshot({ publisherId: target.publisherId, refresh: input.refresh }));
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "pz_list_links_websites_and_tags",
    {
      title: "List Tracking Shortlinks, Partner Websites, v3 JS Tags, Jobs & Reference Data",
      description:
        "Read-only inspector for v2 Tracking Links, v1 Partner Websites, v3 Partnerize Tags & available Tag Features, v1 Background Jobs (/job/{id}), and v1 Reference lookup tables.",
      inputSchema: z.object({
        ...TargetFields,
        resource: z.enum(["links", "websites", "tags", "tag_catalog_features", "job", "reference"]),
        entityId: z.string().trim().regex(PZ_ID_REGEX).optional().describe("linkId, websiteId, tagId, or jobId"),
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
          ])
          .optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        refresh: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        if (input.resource === "job") {
          if (!input.entityId) return errorResult("Pass entityId=<jobId> when resource='job'.");
          return okJson(await client.getJobV1(input.entityId));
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
        "Constructs a strictly ordered Partnerize prf.hn deep link (camref -> creativeref -> pubref -> ar -> destination) with site pubref prefixing.",
      inputSchema: z.object({
        site: z.string().trim().optional(),
        camref: z.string().trim().regex(PZ_ID_REGEX).describe("Approved campaign camref"),
        destinationUrl: z.string().url().optional(),
        pubref: z.string().trim().optional(),
        creativeref: z.string().trim().regex(PZ_ID_REGEX).optional(),
        adref: z.string().trim().optional(),
        trackingDomain: z.string().trim().optional().describe("Defaults to https://prf.hn or pass custom tracking_subdomain"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const profile = input.site ? loadSiteProfiles().get(input.site) : undefined;
        return okJson(
          buildPrfDeepLink({
            camref: input.camref,
            creativeref: input.creativeref,
            pubref: formatPubref(profile?.pubrefPrefix ?? null, input.pubref),
            adref: input.adref,
            destinationUrl: input.destinationUrl,
            trackingDomain: input.trackingDomain,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // -------------------------------------------------------------------------
  // WRITE TOOLS (4 Tools — Guardrailed & Logged to SQLite mutation_log)
  // -------------------------------------------------------------------------
  server.registerTool(
    "pz_mutate_tracking_link",
    {
      title: "Create or Update Partnerize v2 Tracking Shortlink (Write)",
      description:
        "Creates (POST) or updates/retargets (PATCH) a Partnerize v2 managed tracking shortlink (/v2/publishers/{id}/links).",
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
        const effectivePubref = formatPubref(target.pubrefPrefix, input.pubref);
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
      title: "Apply to Campaigns, Respond to Invitations, or Acknowledge v3 Terms (Write)",
      description:
        "Submits spec-exact v2 Campaign Requests ({ campaign_requests: [{ advertiser_id, campaign_id }] }), accepts/declines v2 Invitations ({ campaign_ids }), or acknowledges v3 Campaign Terms & Conditions.",
      inputSchema: z.object({
        ...TargetFields,
        operation: z.enum(["apply_campaigns", "accept_invitations", "decline_invitations", "acknowledge_terms_v3"]),
        campaignRequests: z
          .array(
            z.object({
              campaignId: z.string().trim().regex(PZ_ID_REGEX),
              advertiserId: z.string().trim().regex(PZ_ID_REGEX).optional().describe("Auto-resolved from Discovery v2 if omitted"),
            })
          )
          .optional(),
        campaignIds: z.array(z.string().trim().regex(PZ_ID_REGEX)).optional().describe("Campaign IDs for accept/decline invitations"),
        campaignTermsAndConditionsId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        dryRun: z.boolean().default(true).describe("Defaults to true so brand applications/terms can be verified before live dispatch"),
        confirm: z.boolean().default(false).describe("Required for decline_invitations"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);

        if (input.operation === "apply_campaigns") {
          if (!input.campaignRequests?.length) return errorResult("Pass campaignRequests when operation='apply_campaigns'.");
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

        if (!input.campaignIds?.length) return errorResult("Pass campaignIds for invitation accept/decline.");
        return okJson(
          await client.respondToInvitations({
            publisherId: target.publisherId,
            action: input.operation === "accept_invitations" ? "accept" : "decline",
            campaignIds: input.campaignIds,
            dryRun: input.dryRun,
            confirm: input.confirm,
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
      title: "Create or Delete Partnerize Transaction Queries for Commission Recovery (Write)",
      description:
        "Creates batch Transaction Queries (/user/publisher/{id}/tq/create) using spec-validated transaction_query_type ('untracked' | 'incorrect_commission' | 'declined') or deletes a pending TQ.",
      inputSchema: z.object({
        ...TargetFields,
        action: z.enum(["create", "delete"]).default("create"),
        queries: z.array(TqItemSchema).min(1).max(25).optional(),
        transactionQueryId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        dryRun: z.boolean().default(true).describe("Defaults to true; set false to dispatch live commission dispute"),
        confirm: z.boolean().default(false).describe("Required when action='delete'"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        const target = resolvePublisherTarget(input);
        if (input.action === "delete") {
          if (!input.transactionQueryId) return errorResult("Pass transactionQueryId when action='delete'.");
          return okJson(
            await client.deleteTransactionQuery({
              publisherId: target.publisherId,
              transactionQueryId: input.transactionQueryId,
              dryRun: input.dryRun,
              confirm: input.confirm,
            })
          );
        }

        if (!input.queries?.length) return errorResult("Pass queries[] when action='create'.");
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
      title: "Manage Partner Websites (v1) & Partnerize JS Tags / Tag Features (v3) (Write)",
      description:
        "Validates website SSL, creates/updates/deletes Partner Websites, or creates/updates/deletes Partnerize v3 Tags and Tag Features ({ name, config }).",
      inputSchema: z.object({
        ...TargetFields,
        operation: z.enum([
          "validate_website",
          "create_website",
          "update_website",
          "delete_website",
          "create_tag",
          "update_tag",
          "delete_tag",
          "enable_tag_feature",
          "disable_tag_feature",
        ]),
        websiteUrl: z.string().url().optional(),
        websiteId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        websiteName: z.string().trim().optional(),
        websiteDescription: z.string().trim().optional(),
        websiteCountry: z.string().trim().length(2).optional(),
        websiteType: z.number().int().positive().optional(),
        websiteVertical: z.number().int().positive().optional(),
        tagId: z.string().trim().regex(PZ_ID_REGEX).optional(),
        tagName: z.string().trim().min(1).max(255).optional(),
        tagActive: z.boolean().optional(),
        featureName: z.string().trim().min(1).optional(),
        featureConfig: z.record(z.string(), z.unknown()).optional(),
        dryRun: z.boolean().default(false),
        confirm: z.boolean().default(false).describe("Required for delete_website, delete_tag, and disable_tag_feature"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (input) => {
      try {
        if (input.operation === "validate_website") {
          if (!input.websiteUrl) return errorResult("Pass websiteUrl for validate_website.");
          return okJson(await client.validatePartnerWebsite(input.websiteUrl));
        }

        const target = resolvePublisherTarget(input);

        if (
          input.operation === "create_website" ||
          input.operation === "update_website" ||
          input.operation === "delete_website"
        ) {
          if (input.operation === "delete_website") {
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

          if (!input.websiteUrl) return errorResult("websiteUrl is required to create or update a Partner Website.");
          if (input.operation === "update_website" && !input.websiteId) {
            return errorResult("websiteId is required for update_website.");
          }

          return okJson(
            await client.mutatePartnerWebsites({
              publisherId: target.publisherId,
              action: input.operation === "create_website" ? "create" : "update",
              websites: [
                {
                  ...(input.websiteId ? { website_id: input.websiteId } : {}),
                  website_url: input.websiteUrl,
                  ...(input.websiteName !== undefined ? { website_name: input.websiteName } : {}),
                  ...(input.websiteDescription ? { description: input.websiteDescription } : {}),
                  ...(input.websiteCountry ? { website_country: input.websiteCountry.toUpperCase() } : {}),
                  ...(input.websiteType !== undefined ? { website_type: input.websiteType } : {}),
                  ...(input.websiteVertical !== undefined ? { website_vertical: input.websiteVertical } : {}),
                  active: "y",
                },
              ],
              dryRun: input.dryRun,
            })
          );
        }

        const tagActionMap = {
          create_tag: "create_tag",
          update_tag: "update_tag",
          delete_tag: "delete_tag",
          enable_tag_feature: "enable_feature",
          disable_tag_feature: "disable_feature",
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
  // SDK v2 builds differ on serveStdio's return type (void vs StdioServerHandle
  // with close()); handle both defensively. stdout is the protocol channel.
  const maybeHandle = serveStdio(() => createPartnerizeMcpServer(store)) as unknown as
    | { close?: () => Promise<unknown> }
    | undefined;

  const shutdown = () => {
    void maybeHandle?.close?.().finally(() => {
      try {
        store.close();
      } catch {
        // already closed
      }
      process.exit(0);
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
