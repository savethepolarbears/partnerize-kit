import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Isolate config from any developer .env before importing src modules.
process.env.PARTNERIZE_ENV_FILE = join(tmpdir(), "partnerize-kit-nonexistent.env");
process.env.PARTNERIZE_APPLICATION_KEY = "test-app-key";
process.env.PARTNERIZE_USER_API_KEY = "test-api-key";
process.env.PARTNERIZE_TPS_LIMIT = "20";
process.env.PARTNERIZE_ANALYTICS_TPS_LIMIT = "20";
process.env.PARTNERIZE_ENABLE_WRITES = "false";
process.env.PARTNERIZE_ALLOW_DESTRUCTIVE = "false";
process.env.PARTNERIZE_DEFAULT_PUBLISHER_ID = "1l1007802";
process.env.PARTNERIZE_SITES_JSON = JSON.stringify({
  "greece-main": { publisherId: "1l1007802", domain: "santorinisecrets.com", pubrefPrefix: "ss" },
});
process.env.PARTNERIZE_DEFAULT_SITE = "greece-main";
delete process.env.PARTNERIZE_BASE_URL;

const { buildPrfDeepLink, extractCamrefFromTrackingUrl } = await import("../src/core/deeplink.js");
const { formatPubref, resolvePublisherTarget } = await import("../src/core/config.js");
const { PartnerizeSqliteStore } = await import("../src/core/sqlite-store.js");
const { PartnerizeClient, normalizeAnalyticsTimestamp } = await import("../src/core/partnerize-client.js");

interface CapturedCall {
  url: string;
  method: string;
  body: any;
  headers: Record<string, string>;
}

function mockFetch(handler: (url: string, init: any) => Response) {
  const calls: CapturedCall[] = [];
  const fetchFn = (async (input: any, init?: any) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("deeplink: strict segment order camref → creativeref → pubref → ar → destination (raw destination, per official server examples)", () => {
  const built = buildPrfDeepLink({
    camref: "1101l9876",
    creativeref: "1111l42",
    pubref: formatPubref("ss", "oia-hotels-cta"),
    adref: "banner1",
    destinationUrl: "https://merchant.example/hotels?city=oia",
  });
  assert.equal(
    built.trackingUrl,
    "https://prf.hn/click/camref:1101l9876/creativeref:1111l42/pubref:ss__oia-hotels-cta/ar:banner1/destination:https://merchant.example/hotels?city=oia"
  );
  assert.equal(built.linkRel, "nofollow sponsored noopener");
  assert.equal(extractCamrefFromTrackingUrl(built.trackingUrl), "1101l9876");
  assert.equal(extractCamrefFromTrackingUrl("https://prf.hn/click/camref:abc/pubref:x/destination:http://t"), "abc");

  const encoded = buildPrfDeepLink({
    camref: "1101l9876",
    destinationUrl: "https://merchant.example/hotels?city=oia",
    encodeDestination: true,
  });
  assert.match(encoded.trackingUrl, /destination:https%3A%2F%2Fmerchant\.example%2Fhotels%3Fcity%3Doia$/);
});

test("config: site alias resolution, pubref prefixing, ID regex (incl. invitation '|')", () => {
  const target = resolvePublisherTarget({ site: "greece-main" });
  assert.equal(target.publisherId, "1l1007802");
  assert.equal(target.pubrefPrefix, "ss");
  assert.equal(formatPubref("ss", "oia-hotels-cta"), "ss__oia-hotels-cta");
  assert.equal(formatPubref("ss", "ss__already"), "ss__already");
  assert.equal(formatPubref(null, "  spaced slug  "), "spaced slug");
  // Invitation IDs may contain '|'
  assert.equal(resolvePublisherTarget({ publisherId: "abc|123" }).publisherId, "abc|123");
});

test("analytics explode body is spec-strict: scope {partner}, required metrics+group_by, no extra props, date expansion", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  const { fetchFn, calls } = mockFetch(() =>
    jsonResponse(
      { data: [{ campaign: "X", total_partner_commission: 12.5 }] },
      200,
      { "X-Total-Row-Count": "1", "X-Approximate-Metrics": "total_commission", "X-RateLimit-Remaining": "9" }
    )
  );
  const client = new PartnerizeClient(store, fetchFn);
  const res = await client.queryAnalyticsV3({
    publisherId: "1l1007802",
    dataSource: "conversions",
    endpoint: "explode",
    dateTimeRanges: [{ start: "2026-11-01", end: "2026-12-11" }],
    groupBy: ["campaign", "publisher_reference"],
    outputCurrency: "EUR",
    top: 25,
  });
  assert.equal(calls.length, 1);
  const body = calls[0]!.body;
  assert.deepEqual(Object.keys(body).sort(), ["date_time_ranges", "group_by", "metrics", "output_currency", "scope", "top"]);
  assert.deepEqual(body.scope, { partner: "1l1007802" });
  assert.deepEqual(body.date_time_ranges, [{ start: "2026-11-01T00:00:00", end: "2026-12-11T23:59:59" }]);
  assert.deepEqual(body.metrics, ["total_conversions", "total_order_value", "total_partner_commission"]);
  assert.equal(body.output_currency, "EUR");
  assert.equal(res.totalRowCount, 1);
  assert.deepEqual((res as any).approximateMetrics, ["total_commission"]);

  // Rate-limit telemetry landed in the analytics bucket.
  const telemetry = store.getRateLimitTelemetry();
  assert.ok(telemetry.some((t) => t.bucketKey === "partnerize:analytics" && t.remainingTokens === 9));
  assert.equal(normalizeAnalyticsTimestamp("2026-11-01", "start"), "2026-11-01T00:00:00");
  assert.equal(normalizeAnalyticsTimestamp("2026-11-01", "end"), "2026-11-01T23:59:59");
  store.close();
});

test("analytics filter endpoint omits metrics (spec: not in filter schema) and rejects missing group_by", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  const { fetchFn, calls } = mockFetch(() => jsonResponse({ data: [] }));
  const client = new PartnerizeClient(store, fetchFn);
  await client.queryAnalyticsV3({
    publisherId: "1l1007802",
    dataSource: "conversions",
    endpoint: "filter",
    dateTimeRanges: [{ start: "2026-11-01T00:00:00+00:00", end: "2026-12-11T23:59:59+00:00" }],
    groupBy: ["campaign"],
    metrics: ["total_conversions"], // must be dropped for filter
    top: 5,
  });
  const body = calls[0]!.body;
  assert.ok(!("metrics" in body), "filter body must not contain metrics");
  assert.equal(body.top, 5);
  await assert.rejects(
    client.queryAnalyticsV3({
      publisherId: "1l1007802",
      dataSource: "clicks",
      endpoint: "explode",
      dateTimeRanges: [{ start: "2026-11-01", end: "2026-12-11" }],
    }),
    /requires at least one groupBy/
  );
  store.close();
});

test("write gate: dryRun journals without fetching; live writes blocked when ENABLE_WRITES=false; destructive needs flag+confirm", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  const { fetchFn, calls } = mockFetch(() => jsonResponse({ link: { id: "1011l10" } }, 200));
  const client = new PartnerizeClient(store, fetchFn);

  const dry = await client.createTrackingLink({
    publisherId: "1l1007802",
    campaignId: "4d36c720be593",
    destinationUrl: "https://merchant.example/deal",
    dryRun: true,
  });
  assert.equal(dry.executed, false);
  assert.equal(dry.dryRun, true);
  assert.equal(calls.length, 0);
  const log1 = store.listMutations(5);
  assert.equal(log1.length, 1);
  assert.equal(log1[0]?.dryRun, true);
  assert.equal(log1[0]?.operation, "create_tracking_link");

  await assert.rejects(
    client.createTrackingLink({ publisherId: "1l1007802", campaignId: "4d36c720be593" }),
    /Write blocked/
  );

  process.env.PARTNERIZE_ENABLE_WRITES = "true";
  await assert.rejects(
    client.respondToInvitations({
      publisherId: "1l1007802",
      action: "decline",
      campaignIds: ["1111l13"],
    }),
    /ALLOW_DESTRUCTIVE/
  );
  process.env.PARTNERIZE_ALLOW_DESTRUCTIVE = "true";
  await assert.rejects(
    client.respondToInvitations({
      publisherId: "1l1007802",
      action: "decline",
      campaignIds: ["1111l13"],
    }),
    /confirm=true/
  );
  process.env.PARTNERIZE_ENABLE_WRITES = "false";
  process.env.PARTNERIZE_ALLOW_DESTRUCTIVE = "false";
  assert.equal(calls.length, 0);
  store.close();
});

test("spec-exact write bodies: invitations {campaign_ids}, TQ transaction_query_type + job passthrough, tag create scope", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  process.env.PARTNERIZE_ENABLE_WRITES = "true";
  const { fetchFn, calls } = mockFetch((url) => {
    if (url.includes("/invitations/accept")) return new Response(null, { status: 204 });
    if (url.includes("/tq/create")) return jsonResponse({ job: { job_id: "111111l470", status: "complete" } });
    if (url.includes("/partnerize-tags")) return jsonResponse({ data: { id: "111111l3" } }, 201);
    return jsonResponse({});
  });
  const client = new PartnerizeClient(store, fetchFn);

  await client.respondToInvitations({ publisherId: "1l1007802", action: "accept", campaignIds: ["1111l13", "1111l14"] });
  assert.deepEqual(calls[0]?.body, { campaign_ids: ["1111l13", "1111l14"] });

  const tq = await client.createTransactionQueries({
    publisherId: "1l1007802",
    queries: [
      {
        camref: "hrDu67",
        transactionQueryType: "untracked",
        conversionReference: "AF222PO",
        conversionDateTime: "2017-01-01 00:00",
        conversionValue: 67.12,
        expectedCommission: 6.71,
        conversionCurrency: "GBP",
      },
    ],
  });
  assert.deepEqual(calls[1]?.body, {
    transaction_queries: [
      {
        camref: "hrDu67",
        transaction_query_type: "untracked",
        conversion_reference: "AF222PO",
        conversion_date_time: "2017-01-01 00:00",
        conversion_value: 67.12,
        conversion_currency: "GBP",
        expected_commission: 6.71,
      },
    ],
  });
  assert.equal((tq.data as any)?.job?.job_id, "111111l470");

  await client.mutatePartnerizeTag({ publisherId: "1l1007802", action: "create_tag", name: "main" });
  assert.deepEqual(calls[2]?.body, { name: "main", scope: { partner: "1l1007802" } });

  process.env.PARTNERIZE_ENABLE_WRITES = "false";
  store.close();
});

test("campaign-requests: body {campaign_requests:[{advertiser_id,campaign_id}]} with advertiser auto-resolution from discovery", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  process.env.PARTNERIZE_ENABLE_WRITES = "true";
  const { fetchFn, calls } = mockFetch((url) => {
    if (url.includes("/discovery/advertisers")) {
      return jsonResponse({
        advertisers: [{ id: "1l999", campaigns: [{ id: "1111l13" }] }],
      });
    }
    return jsonResponse({ success_count: 1, failure_count: 0 }, 201);
  });
  const client = new PartnerizeClient(store, fetchFn);
  await client.createCampaignRequests({
    publisherId: "1l1007802",
    requests: [{ campaignId: "1111l13" }],
  });
  const post = calls.find((c) => c.url.includes("/campaign-requests"));
  assert.deepEqual(post?.body, {
    campaign_requests: [{ advertiser_id: "1l999", campaign_id: "1111l13" }],
  });
  process.env.PARTNERIZE_ENABLE_WRITES = "false";
  store.close();
});

test("conversions report: required start_date default, statuses[]/multipivot params, cursor extraction, BigInt sums", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  const { fetchFn, calls } = mockFetch(() =>
    jsonResponse({
      count: 2,
      conversions: [
        {
          conversion_data: {
            conversion_id: "c1",
            campaign_id: "1111l13",
            conversion_reference: "ORDER-1",
            publisher_reference: "ss__hero",
            was_disputed: false,
            currency: "EUR",
            conversion_value: { value: "0.10", publisher_commission: "0.10", conversion_status: "rejected" },
            conversion_items: [{ sku: "A1", reject_reason: "Missing voucher" }],
          },
        },
        {
          conversion_data: {
            conversion_id: "c2",
            campaign_id: "1111l13",
            conversion_reference: "ORDER-2",
            was_disputed: true,
            currency: "EUR",
            conversion_value: { value: "0.20", publisher_commission: "0.20", conversion_status: "rejected" },
          },
        },
      ],
      hypermedia: {
        pagination: { next_page: "/reporting/report_publisher/publisher/1l1007802/conversion.json?limit=300&cursor_id=10325942995" },
      },
    })
  );
  const client = new PartnerizeClient(store, fetchFn);
  const res = await client.getConversionsReport({
    publisherId: "1l1007802",
    statuses: ["rejected"],
    pubrefs: ["ss__hero"],
    refresh: true,
  });
  const url = new URL(calls[0]!.url);
  assert.ok(url.searchParams.get("start_date"), "start_date defaulted");
  assert.equal(url.searchParams.get("statuses[]"), "rejected");
  assert.equal(url.searchParams.get("multipivot[publisher_reference][]"), "ss__hero");
  assert.equal(res.nextCursorId, "10325942995");
  assert.equal(res.batchSum.publisherCommission, "0.30");
  assert.equal(res.conversions[0]?.wasDisputed, false);
  assert.deepEqual(res.conversions[0]?.rejectReasons, ["Missing voucher"]);
  store.close();
});

test("participations: fields[]/status[] bracket params sent; camref extracted from tracking_link; terms-blocked counted", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  const { fetchFn, calls } = mockFetch(() =>
    jsonResponse({
      data: [
        {
          campaign_id: "1111l13",
          brand_id: "1l999",
          status: "a",
          agreed_latest_terms: "n",
          campaign_info: { title: "Hotel Brand", tracking_link: "https://prf.hn/click/camref:1101l9876/destination:http://x" },
        },
      ],
    })
  );
  const client = new PartnerizeClient(store, fetchFn);
  const res = await client.listParticipationsV3({ publisherId: "1l1007802", statuses: ["a", "t"], refresh: true });
  const url = new URL(calls[0]!.url);
  assert.deepEqual(url.searchParams.getAll("status[]"), ["a", "t"]);
  assert.ok(url.searchParams.getAll("fields[]").includes("camref"));
  assert.equal(res.participations[0]?.camref, "1101l9876");
  assert.equal(res.termsBlockedCount, 1);
  store.close();
});
