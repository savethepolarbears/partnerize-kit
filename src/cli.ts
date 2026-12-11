#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  formatPubref,
  loadSiteProfiles,
  resolvePublisherTarget,
} from "./core/config.js";
import { buildPrfDeepLink } from "./core/deeplink.js";
import type { ReferenceResource, TransactionQueryType } from "./core/partnerize-client.js";
import { PartnerizeClient } from "./core/partnerize-client.js";
import { PartnerizeSqliteStore } from "./core/sqlite-store.js";
import { startPartnerizeMcpStdio } from "./mcp-server.js";

const USAGE = `partnerize-kit v2.0 (pz) — OpenAPI 1.4.99 Partnerize CLI & MCP

Read & Analytics Commands:
  pz status [--limit 20]
  pz participations [--status a,p,r,t] [--campaign-status a,r] [--v1] [--site <alias>] [--refresh]
  pz brands [--site <alias>] [--refresh]
  pz discover [--advertiser <id>] [--search <term>] [--site <alias>] [--refresh]
  pz invitations [--site <alias>] [--refresh]
  pz terms [--campaigns <id1,id2>] [--v3] [--locale en] [--site <alias>]
  pz yield --campaign <id> [--all] [--site <alias>] [--refresh]
  pz vouchers --campaign <id> [--site <alias>] [--refresh]
  pz feeds [--campaign <id>] [--site <alias>] [--refresh]
  pz analytics --source conversions|clicks|impressions --endpoint count|explode|timeseries|filter --start YYYY-MM-DD --end YYYY-MM-DD [--group campaign,publisher_reference] [--metrics m1,m2] [--currency EUR] [--interval P1D] [--top 50] [--site <alias>]
  pz conversions [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--status approved,pending,rejected] [--campaign <id>] [--pubref <slug>] [--cursor <id>] [--site <alias>]
  pz tq:scan [--start YYYY-MM-DD] [--min-commission 5] [--site <alias>] [--refresh]
  pz tq:list [--state pending|approved|rejected] [--type untracked|incorrect_commission|declined] [--site <alias>]
  pz financials [--selfbills] [--selfbill-id <id>] [--site <alias>] [--refresh]
  pz links [--link <id>] [--site <alias>] [--refresh]
  pz websites [--website <id>] [--site <alias>] [--refresh]
  pz tags [--tag <id>] [--catalog] [--site <alias>] [--refresh]
  pz job --id <jobId>
  pz ref --type country|currency|timezone|device|user_context|traffic_source|conversion_type|conversion_metric|partnership_model
  pz deeplink --camref <camref> [--url <https://...>] [--pubref <slug>] [--domain <https://prf.hn>] [--site <alias>]

Actionable Write Commands (Logged to SQLite mutation_log; pass --dry-run to preview):
  pz links:create --campaign <id> [--url <https://...>] [--pubref <slug>] [--desc <text>] [--site <alias>] [--dry-run]
  pz links:update --link <linkId> [--url <https://...>] [--active true|false] [--desc <text>] [--site <alias>] [--dry-run]
  pz campaigns:apply --campaigns <campId1[:advId1],campId2[:advId2]> [--site <alias>] [--dry-run]
  pz invitations:accept --campaigns <campId1,campId2> [--site <alias>] [--dry-run]
  pz invitations:decline --campaigns <campId1,campId2> --confirm [--site <alias>] [--dry-run]
  pz terms:ack --terms-id <v3TermsId> [--site <alias>] [--dry-run]
  pz tq:create --camref <ref> --type untracked|incorrect_commission|declined --order <ref> [--date "YYYY-MM-DD HH:mm:ss"] [--value 120.00] [--currency EUR] [--expected 12.00] [--pubref <slug>] [--notes <text>] [--dry-run]
  pz tq:delete --id <tqId> --confirm [--site <alias>] [--dry-run]
  pz websites:validate --url <https://...>
  pz websites:create --url <https://...> [--name <title>] [--country NL] [--site <alias>] [--dry-run]
  pz tags:create --name <tagName> [--site <alias>] [--dry-run]
  pz tags:enable-feature --tag <tagId> --feature <featureName> [--site <alias>] [--dry-run]
  pz mcp
`;

function splitCsv(val?: string): string[] {
  return val ? val.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

async function runCli(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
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
      advertiser: { type: "string" },
      search: { type: "string" },
      locale: { type: "string" },
      campaign: { type: "string" },
      campaigns: { type: "string" },
      "terms-id": { type: "string" },
      link: { type: "string" },
      website: { type: "string" },
      tag: { type: "string" },
      feature: { type: "string" },
      id: { type: "string" },
      camref: { type: "string" },
      url: { type: "string" },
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
      interval: { type: "string" },
      top: { type: "string" },
      start: { type: "string" },
      end: { type: "string" },
      cursor: { type: "string" },
      state: { type: "string" },
      type: { type: "string" },
      date: { type: "string" },
      order: { type: "string" },
      value: { type: "string" },
      currency: { type: "string" },
      expected: { type: "string" },
      "min-commission": { type: "string" },
      limit: { type: "string" },
      offset: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      confirm: { type: "boolean", default: false },
      refresh: { type: "boolean", short: "r", default: false },
    },
  });

  const cmd = positionals[0];
  if (values.help || !cmd) {
    console.log(USAGE);
    return;
  }

  if (cmd === "mcp") {
    startPartnerizeMcpStdio();
    return;
  }

  if (cmd === "deeplink") {
    if (!values.camref) throw new Error("--camref is required for pz deeplink.");
    const profile = values.site ? loadSiteProfiles().get(values.site) : undefined;
    const built = buildPrfDeepLink({
      camref: values.camref,
      pubref: formatPubref(profile?.pubrefPrefix ?? null, values.pubref),
      destinationUrl: values.url,
      trackingDomain: values.domain,
    });
    console.log(JSON.stringify(built, null, 2));
    return;
  }

  const store = new PartnerizeSqliteStore();
  try {
    if (cmd === "status") {
      console.log(
        JSON.stringify(
          {
            defaultSite: process.env.PARTNERIZE_DEFAULT_SITE ?? null,
            writesEnabled: process.env.PARTNERIZE_ENABLE_WRITES === "true",
            destructiveAllowed: process.env.PARTNERIZE_ALLOW_DESTRUCTIVE === "true",
            sites: Array.from(loadSiteProfiles().values()),
            rateLimitTelemetry: store.getRateLimitTelemetry(),
            recentMutations: store.listMutations(values.limit ? Number(values.limit) : 20),
          },
          null,
          2
        )
      );
      return;
    }

    const client = new PartnerizeClient(store);

    if (cmd === "job") {
      if (!values.id) throw new Error("Pass --id <jobId>.");
      console.log(JSON.stringify(await client.getJobV1(values.id), null, 2));
      return;
    }

    if (cmd === "ref") {
      if (!values.type) throw new Error("Pass --type <country|currency|timezone|device|...>.");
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
      if (!values.url) throw new Error("Pass --url <https://...>.");
      console.log(JSON.stringify(await client.validatePartnerWebsite(values.url), null, 2));
      return;
    }

    const target = resolvePublisherTarget({
      site: values.site,
      publisherId: values["publisher-id"],
    });

    if (cmd === "participations" || cmd === "campaigns") {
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
            limit: values.limit ? Number(values.limit) : 50,
            offset: values.offset ? Number(values.offset) : 0,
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
      if (!cids.length) throw new Error("Pass --campaigns <id1,id2> (or --v3).");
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

    if (cmd === "yield" || cmd === "commissions") {
      if (!values.campaign) throw new Error("Pass --campaign <campaignId>.");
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
      if (!values.campaign) throw new Error("Pass --campaign <campaignId>.");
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
        throw new Error("Pass --start YYYY-MM-DD and --end YYYY-MM-DD for pz analytics.");
      }
      const dataSource = (values.source as "clicks" | "conversions" | "impressions") ?? "conversions";
      const endpoint = (values.endpoint as "count" | "explode" | "timeseries" | "filter") ?? "explode";
      const groupBy = splitCsv(values.group);
      const metrics = splitCsv(values.metrics);

      console.log(
        JSON.stringify(
          await client.queryAnalyticsV3({
            publisherId: target.publisherId,
            dataSource,
            endpoint,
            dateTimeRanges: [{ start: values.start, end: values.end }],
            groupBy: groupBy.length ? groupBy : endpoint === "explode" ? ["campaign"] : undefined,
            metrics: metrics.length ? metrics : undefined,
            intervalPeriod: values.interval,
            outputCurrency: values.currency,
            top: values.top ? Number(values.top) : 50,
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
            currencies: values.currency ? [values.currency] : undefined,
            campaignIds: values.campaign ? [values.campaign] : undefined,
            pubrefs: values.pubref ? [values.pubref] : undefined,
            cursorId: values.cursor,
            limit: values.limit ? Number(values.limit) : 100,
            offset: values.offset ? Number(values.offset) : undefined,
            refresh: values.refresh,
          }),
          null,
          2
        )
      );
      return;
    }

    if (cmd === "tq:scan") {
      console.log(
        JSON.stringify(
          await client.scanRejectedDisputeCandidates({
            publisherId: target.publisherId,
            startDate: values.start,
            endDate: values.end,
            minCommissionValue: values["min-commission"] ? Number(values["min-commission"]) : 0,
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

    if (cmd === "financials" || cmd === "balance") {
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
            limit: values.limit ? Number(values.limit) : 50,
            offset: values.offset ? Number(values.offset) : 0,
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
      if (!values.campaign) throw new Error("Pass --campaign <id> [--url <https://...>].");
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
      if (!values.link) throw new Error("Pass --link <linkId>.");
      console.log(
        JSON.stringify(
          await client.updateTrackingLink({
            publisherId: target.publisherId,
            linkId: values.link,
            campaignId: values.campaign,
            destinationUrl: values.url,
            description: values.desc,
            active: values.active !== undefined ? values.active === "true" : undefined,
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
      if (!tokens.length) throw new Error("Pass --campaigns <campaignId[:advertiserId],...>.");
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
      if (!campaignIds.length) throw new Error("Pass --campaigns <campId1,campId2>.");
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
      if (!values["terms-id"]) throw new Error("Pass --terms-id <campaignTermsAndConditionsId>.");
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
      const tqType = values.type as TransactionQueryType | undefined;
      if (!values.camref || !tqType || !values.order) {
        throw new Error(
          "Required: --camref <ref> --type untracked|incorrect_commission|declined --order <conversionReference>"
        );
      }
      console.log(
        JSON.stringify(
          await client.createTransactionQueries({
            publisherId: target.publisherId,
            queries: [
              {
                camref: values.camref,
                transactionQueryType: tqType,
                conversionReference: values.order,
                conversionDateTime: values.date,
                conversionValue: values.value !== undefined ? Number(values.value) : undefined,
                conversionCurrency: values.currency,
                expectedCommission: values.expected !== undefined ? Number(values.expected) : undefined,
                publisherReference: formatPubref(target.pubrefPrefix, values.pubref),
                notes: values.notes,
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

    if (cmd === "tq:delete") {
      if (!values.id) throw new Error("Pass --id <transactionQueryId> --confirm.");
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

    if (cmd === "websites:create") {
      if (!values.url) throw new Error("Pass --url <https://...>.");
      console.log(
        JSON.stringify(
          await client.mutatePartnerWebsites({
            publisherId: target.publisherId,
            action: "create",
            websites: [
              {
                website_url: values.url,
                website_name: values.name ?? null,
                website_country: values.country?.toUpperCase(),
                active: "y",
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

    if (cmd === "tags:create") {
      if (!values.name) throw new Error("Pass --name <tagName>.");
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

    if (cmd === "tags:enable-feature") {
      if (!values.tag || !values.feature) throw new Error("Pass --tag <tagId> --feature <featureName>.");
      console.log(
        JSON.stringify(
          await client.mutatePartnerizeTag({
            publisherId: target.publisherId,
            action: "enable_feature",
            tagId: values.tag,
            featureName: values.feature,
            dryRun: values["dry-run"],
          }),
          null,
          2
        )
      );
      return;
    }

    throw new Error(`Unknown subcommand '${cmd}'. Run 'pz --help' for usage.`);
  } finally {
    store.close();
  }
}

runCli().catch((err: unknown) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
