import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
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
  "greece-main": { publisherId: "1l1007802", domain: "greece.example.com", pubrefPrefix: "ss" },
});
process.env.PARTNERIZE_DEFAULT_SITE = "greece-main";
delete process.env.PARTNERIZE_BASE_URL;

const { buildPrfDeepLink, extractCamrefFromTrackingUrl } = await import("../src/core/deeplink.js");
const {
  PZ_ID_REGEX,
  PZ_INVITATION_ID_REGEX,
  formatPubref,
  getRuntimeConfig,
  resolvePublisherTarget,
  resolveSiteProfileOptional,
} = await import("../src/core/config.js");
const { PartnerizeSqliteStore } = await import("../src/core/sqlite-store.js");
const {
  PartnerizeClient,
  estimateAnalyticsTokenCost,
  normalizeAnalyticsTimestamp,
  redactPaymentDetails,
} = await import("../src/core/partnerize-client.js");

interface CapturedCall {
  url: string;
  method: string;
  body: any;
  headers: Record<string, string>;
}

function mockFetch(handler: (url: string, init: any, attemptIndex: number) => Response) {
  const calls: CapturedCall[] = [];
  const fetchFn = (async (input: any, init?: any) => {
    const url = String(input);
    const idx = calls.length;
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return handler(url, init, idx);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("deeplink: strict segment order, bare URL raw, auto-encodes ?query and #fragment, rejects | and bad trackingDomain", () => {
  // Bare URL without query/hash emits raw matching Partnerize official examples
  const bare = buildPrfDeepLink({
    camref: "1101l9876",
    creativeref: "1111l42",
    pubref: formatPubref("ss", "oia-hotels-cta"),
    adref: "banner1",
    destinationUrl: "https://merchant.example/hotels",
  });
  assert.equal(
    bare.trackingUrl,
    "https://prf.hn/click/camref:1101l9876/creativeref:1111l42/pubref:ss__oia-hotels-cta/ar:banner1/destination:https://merchant.example/hotels"
  );
  assert.equal(bare.destinationEncoded, false);
  assert.equal(bare.linkRel, "nofollow sponsored noopener");
  assert.equal(extractCamrefFromTrackingUrl(bare.trackingUrl), "1101l9876");

  // Query string auto-encodes so ?city=oia doesn't attach to prf.hn
  const withQuery = buildPrfDeepLink({
    camref: "1101l9876",
    destinationUrl: "https://merchant.example/hotels?city=oia&stars=5",
  });
  assert.equal(withQuery.destinationEncoded, true);
  assert.match(
    withQuery.trackingUrl,
    /destination:https%3A%2F%2Fmerchant\.example%2Fhotels%3Fcity%3Doia%26stars%3D5$/
  );

  // Hash fragment auto-encodes so browsers don't strip #deals before prf.hn redirect
  const withHash = buildPrfDeepLink({
    camref: "1101l9876",
    destinationUrl: "https://merchant.example/page#deals",
  });
  assert.equal(withHash.destinationEncoded, true);
  assert.match(withHash.trackingUrl, /destination:https%3A%2F%2Fmerchant\.example%2Fpage%23deals$/);

  // Explicit override encodeDestination: false still works if requested
  const forcedRaw = buildPrfDeepLink({
    camref: "1101l9876",
    destinationUrl: "https://merchant.example/hotels?city=oia",
    encodeDestination: false,
  });
  assert.equal(forcedRaw.destinationEncoded, false);
  assert.match(forcedRaw.trackingUrl, /destination:https:\/\/merchant\.example\/hotels\?city=oia$/);

  // Pipe '|' must be rejected in camref and creativeref
  assert.throws(() => buildPrfDeepLink({ camref: "1101|9876" }), /Invalid camref/);
  assert.throws(() => buildPrfDeepLink({ camref: "1101l9876", creativeref: "11|42" }), /Invalid creativeref/);

  // Tracking domain rejects paths/query/credentials/javascript
  assert.throws(
    () => buildPrfDeepLink({ camref: "1101l9876", trackingDomain: "https://prf.hn/evil?x=1" }),
    /Invalid trackingDomain/
  );
  assert.throws(
    () => buildPrfDeepLink({ camref: "1101l9876", trackingDomain: "javascript://prf.hn" }),
    /Unsupported trackingDomain|Invalid trackingDomain/
  );
});

test("config: strict ID regex vs invitation regex, default site lookup, unknown site error, HTTPS baseUrl enforcement", () => {
  const target = resolvePublisherTarget({ site: "greece-main" });
  assert.equal(target.publisherId, "1l1007802");
  assert.equal(target.pubrefPrefix, "ss");
  assert.equal(formatPubref("ss", "oia-hotels-cta"), "ss__oia-hotels-cta");
  assert.equal(formatPubref("ss", "ss__already"), "ss__already");

  // Strict ID regex rejects '|', invitation ID regex permits '|'
  assert.equal(PZ_ID_REGEX.test("1l1007802"), true);
  assert.equal(PZ_ID_REGEX.test("11111|1"), false);
  assert.equal(PZ_INVITATION_ID_REGEX.test("11111|1"), true);
  assert.throws(() => resolvePublisherTarget({ publisherId: "abc|123" }), /Invalid Partnerize publisherId/);

  // resolveSiteProfileOptional honors PARTNERIZE_DEFAULT_SITE and rejects typos
  const defProfile = resolveSiteProfileOptional();
  assert.equal(defProfile?.alias, "greece-main");
  assert.equal(defProfile?.pubrefPrefix, "ss");
  assert.throws(() => resolveSiteProfileOptional("greec-main"), /Unknown Partnerize site alias/);

  // HTTPS enforcement on PARTNERIZE_BASE_URL
  process.env.PARTNERIZE_BASE_URL = "http://evil.example.com";
  assert.throws(() => getRuntimeConfig(), /HTTPS is required/);
  process.env.PARTNERIZE_BASE_URL = "http://localhost:8787";
  assert.equal(getRuntimeConfig().baseUrl, "http://localhost:8787");
  delete process.env.PARTNERIZE_BASE_URL;
});

test("sqlite-store: 0600 WAL/SHM permissions, startup expired sweep, range prefix invalidation, stale header guard", () => {
  const dir = mkdtempSync(join(tmpdir(), "pz-kit-test-"));
  const dbPath = join(dir, "state.sqlite");
  try {
    const store1 = new PartnerizeSqliteStore(dbPath);
    store1.setCached("get:/user/publisher/1l1/campaign/a:abc", "/campaign/a", { ok: 1 }, -1000);
    store1.setCached("get:/user/publisher/1l1/campaign_group:abc", "/campaign_group", { keep: true }, 60_000);
    store1.setCached("get:/user/publisher/1l1/campaign/b:def", "/campaign/b", { drop: true }, 60_000);

    // Underscore in prefix must NOT act as SQLite LIKE wildcard
    store1.invalidateCachePrefix("get:/user/publisher/1l1/campaign/");
    assert.equal(store1.getCached("get:/user/publisher/1l1/campaign/b:def"), null);
    assert.deepEqual(store1.getCached("get:/user/publisher/1l1/campaign_group:abc")?.payload, { keep: true });

    // Record a mutation to ensure WAL file exists and check 0600 permissions
    store1.recordMutation({
      operation: "test_op",
      method: "POST",
      path: "/test",
      dryRun: true,
      httpStatus: null,
      requestBody: {},
      responseBody: {},
    });

    if (process.platform !== "win32") {
      assert.equal(statSync(dbPath).mode & 0o777, 0o600);
      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        try {
          assert.equal(statSync(sidecar).mode & 0o777, 0o600);
        } catch (err: any) {
          if (err?.code !== "ENOENT") throw err;
        }
      }
    }

    // Header sync must ignore empty header responses (no stale timestamp refresh)
    store1.syncRateLimitHeaders("partnerize:rest", {
      limit: 60,
      remaining: 50,
      resetSeconds: 30,
      retryAfterSeconds: null,
    });
    const beforeTs = store1.getRateLimitTelemetry()[0]?.updatedAtUtc;
    store1.syncRateLimitHeaders("partnerize:rest", {
      limit: null,
      remaining: null,
      resetSeconds: null,
      retryAfterSeconds: null,
    });
    const afterTs = store1.getRateLimitTelemetry()[0]?.updatedAtUtc;
    assert.equal(afterTs, beforeTs);

    // Token-cost backoff: remaining=4 with queryCost=10 should push nextAllowedUtc into future
    store1.syncRateLimitHeaders(
      "partnerize:analytics",
      { limit: 60, remaining: 4, resetSeconds: 45, retryAfterSeconds: null },
      10
    );
    const analyticsRow = store1.getRateLimitTelemetry().find((r) => r.bucketKey === "partnerize:analytics");
    assert.ok(analyticsRow && Date.parse(analyticsRow.nextAllowedUtc) > Date.now() + 30_000);

    store1.close();

    // Reopen triggers startup expired-cache sweep without error
    const store2 = new PartnerizeSqliteStore(dbPath);
    assert.equal(store2.getCached("get:/user/publisher/1l1/campaign/a:abc"), null);
    assert.deepEqual(store2.getCached("get:/user/publisher/1l1/campaign_group:abc")?.payload, { keep: true });
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("analytics: strict bodies, token cost estimation, clicks/impressions interval.field validation", async () => {
  assert.equal(
    estimateAnalyticsTokenCost("explode", [{ start: "2026-01-01", end: "2026-06-01" }]),
    3
  );
  assert.equal(
    estimateAnalyticsTokenCost("count", [{ start: "2026-01-01", end: "2026-06-01" }]),
    2
  );
  assert.equal(
    estimateAnalyticsTokenCost("explode", [{ start: "2023-01-01", end: "2026-01-01" }]),
    10
  );
  assert.equal(
    estimateAnalyticsTokenCost(
      "explode",
      [{ start: "2023-01-01", end: "2026-01-01" }],
      [{ start: "2020-01-01", end: "2023-01-01" }]
    ),
    15
  );

  const store = new PartnerizeSqliteStore(":memory:");
  const { fetchFn, calls } = mockFetch(() =>
    jsonResponse(
      { data: [{ campaign: "X", total_partner_commission: 12.5 }] },
      200,
      { "X-Total-Row-Count": "1", "X-Approximate-Metrics": "total_commission", "X-RateLimit-Remaining": "25" }
    )
  );
  const client = new PartnerizeClient(store, fetchFn);

  // Rejects conversion-only intervalField on clicks & impressions
  await assert.rejects(
    client.queryAnalyticsV3({
      publisherId: "1l1007802",
      dataSource: "clicks",
      endpoint: "timeseries",
      dateTimeRanges: [{ start: "2026-11-01", end: "2026-12-11" }],
      intervalField: "approved_at",
    }),
    /Invalid intervalField 'approved_at' for dataSource 'clicks'/
  );
  await assert.rejects(
    client.queryAnalyticsV3({
      publisherId: "1l1007802",
      dataSource: "impressions",
      endpoint: "count",
      dateTimeRanges: [{ start: "2026-11-01", end: "2026-12-11", field: "check_in_date" }],
    }),
    /Invalid date_time_ranges\[\]\.field 'check_in_date'/
  );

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
  assert.deepEqual(Object.keys(body).sort(), [
    "date_time_ranges",
    "group_by",
    "metrics",
    "output_currency",
    "scope",
    "top",
  ]);
  assert.equal((res as any).estimatedTokenCost, 3);
  assert.equal(normalizeAnalyticsTimestamp("2026-11-01", "start"), "2026-11-01T00:00:00");
  store.close();
});

test("conversions: multi-currency batchSumByCurrency avoids mixing EUR + JPY; dispute scanner paginates & recovers zeroed commissions", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  let convPageCalls = 0;
  const { fetchFn } = mockFetch((url) => {
    if (url.includes("/participations")) {
      return jsonResponse({
        data: [{ campaign_id: "1111l13", camref: "1101l9876", status: "a" }],
      });
    }
    if (url.includes("/campaign/a")) {
      return jsonResponse({
        campaigns: [
          {
            campaign: {
              campaign_id: "1111l13",
              tq_enabled: "y",
              default_commission_rate: "10",
            },
          },
        ],
      });
    }
    if (url.includes("/conversion.json")) {
      convPageCalls++;
      if (!url.includes("cursor_id=page2")) {
        return jsonResponse({
          count: 2,
          conversions: [
            {
              conversion_data: {
                conversion_id: "c1",
                campaign_id: "1111l13",
                conversion_reference: "ORD-EUR-ZERO",
                was_disputed: false,
                currency: "EUR",
                conversion_value: { value: "200.00", publisher_commission: "0.00", conversion_status: "rejected" },
                conversion_items: [{ sku: "HOTEL", item_publisher_commission: "0.00", reject_reason: "Cancelled" }],
              },
            },
            {
              conversion_data: {
                conversion_id: "c2",
                campaign_id: "1111l13",
                conversion_reference: "ORD-JPY-ITEM",
                was_disputed: false,
                currency: "JPY",
                conversion_value: { value: "5000", publisher_commission: "0", conversion_status: "rejected" },
                conversion_items: [{ sku: "FLIGHT", item_publisher_commission: "500", reject_reason: "Duplicate" }],
              },
            },
          ],
          hypermedia: {
            pagination: {
              next_page: "/reporting/report_publisher/publisher/1l1007802/conversion.json?limit=300&cursor_id=page2",
            },
          },
        });
      }
      return jsonResponse({
        count: 1,
        conversions: [
          {
            conversion_data: {
              conversion_id: "c3",
              campaign_id: "1111l13",
              conversion_reference: "ORD-PAGE2",
              was_disputed: false,
              currency: "EUR",
              conversion_value: { value: "100.00", publisher_commission: "12.50", conversion_status: "rejected" },
            },
          },
        ],
      });
    }
    return jsonResponse({});
  });

  const client = new PartnerizeClient(store, fetchFn);

  // First check multi-currency getConversionsReport directly
  const page1 = await client.getConversionsReport({
    publisherId: "1l1007802",
    statuses: ["rejected"],
    refresh: true,
  });
  assert.equal(page1.mixedCurrencies, true);
  assert.equal(page1.batchSum, null);
  assert.equal(page1.batchSumByCurrency.EUR?.saleValue, "200.00");
  assert.equal(page1.batchSumByCurrency.JPY?.saleValue, "5000.00");

  // Now check multi-page dispute scan + zeroed commission fallback
  convPageCalls = 0;
  const scan = await client.scanRejectedDisputeCandidates({
    publisherId: "1l1007802",
    minCommissionValue: 5,
    refresh: true,
  });
  assert.equal(convPageCalls, 2);
  assert.equal(scan.pagesScanned, 2);
  assert.equal(scan.actionableCandidateCount, 3);
  assert.ok(scan.currencyWarning, "Should warn when minCommissionValue applied across mixed currencies");

  const c1 = scan.candidates.find((c) => c.conversionReference === "ORD-EUR-ZERO");
  assert.equal(c1?.lostCommission, 20);
  assert.equal(c1?.commissionSource, "estimated_from_default_rate");
  assert.equal(c1?.readyTqPayload?.expectedCommission, 20);

  const c2 = scan.candidates.find((c) => c.conversionReference === "ORD-JPY-ITEM");
  assert.equal(c2?.lostCommission, 500);
  assert.equal(c2?.commissionSource, "items");

  const c3 = scan.candidates.find((c) => c.conversionReference === "ORD-PAGE2");
  assert.equal(c3?.lostCommission, 12.5);
  assert.equal(c3?.commissionSource, "order");

  store.close();
});

test("discoverBrands client-side search & createCampaignRequests pagination past 200", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  process.env.PARTNERIZE_ENABLE_WRITES = "true";
  const { fetchFn, calls } = mockFetch((url) => {
    if (url.includes("/discovery/advertisers")) {
      const u = new URL(url);
      assert.equal(u.searchParams.has("search"), false, "must not send undocumented ?search= upstream");
      const offset = Number(u.searchParams.get("offset") ?? "0");
      if (offset === 0) {
        // Fill 200 entries so paginator advances to page 2
        const page1 = Array.from({ length: 200 }, (_, i) => ({
          id: `adv${i}`,
          name: i === 5 ? "Hilton Hotels" : `Brand ${i}`,
          campaigns: [{ id: `camp${i}`, title: `Campaign ${i}` }],
        }));
        return jsonResponse({ advertisers: page1 });
      }
      return jsonResponse({
        advertisers: [{ id: "adv250", name: "Aegean Airlines", campaigns: [{ id: "camp250" }] }],
      });
    }
    return jsonResponse({ success_count: 1, failure_count: 0 }, 201);
  });

  const client = new PartnerizeClient(store, fetchFn);
  const searched = await client.discoverBrands({
    publisherId: "1l1007802",
    search: "hilton",
    limit: 200,
    refresh: true,
  });
  assert.equal((searched.data as any).clientSideFiltered, true);
  assert.equal((searched.data as any).filteredCount, 1);

  await client.createCampaignRequests({
    publisherId: "1l1007802",
    requests: [{ campaignId: "camp250" }],
  });
  const post = calls.find((c) => c.url.includes("/campaign-requests"));
  assert.deepEqual(post?.body, {
    campaign_requests: [{ advertiser_id: "adv250", campaign_id: "camp250" }],
  });

  process.env.PARTNERIZE_ENABLE_WRITES = "false";
  store.close();
});

test("requestRaw retries 503 on GET/analytics but NEVER on mutating POST; getJobV1 fetches same-origin output & blocks SSRF", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  process.env.PARTNERIZE_ENABLE_WRITES = "true";
  let getAttempts = 0;
  let postAttempts = 0;

  const { fetchFn } = mockFetch((url, init) => {
    if (url.includes("/reference/currency")) {
      getAttempts++;
      if (getAttempts < 2) return jsonResponse({ error: { message: "Upstream hiccup" } }, 503);
      return jsonResponse({ currencies: ["EUR", "USD"] });
    }
    if (url.includes("/links") && init?.method === "POST") {
      postAttempts++;
      return jsonResponse({ error: { message: "Gateway error" } }, 503);
    }
    if (url.endsWith("/job/job123")) {
      return jsonResponse({
        job: {
          job_id: "job123",
          status: "complete",
          hypermedia: { response: "/job/job123/response.json" },
        },
      });
    }
    if (url.endsWith("/job/job123/response.json")) {
      return jsonResponse({ processed: 1, errors: [] });
    }
    if (url.endsWith("/job/evil")) {
      return jsonResponse({
        job: {
          job_id: "evil",
          status: "complete",
          hypermedia: { response: "https://evil.attacker.example/steal" },
        },
      });
    }
    return jsonResponse({});
  });

  const client = new PartnerizeClient(store, fetchFn);
  const ref = await client.getReferenceData("currency", true);
  assert.equal(getAttempts, 2);
  assert.deepEqual(ref.data.currencies, ["EUR", "USD"]);

  await assert.rejects(
    client.createTrackingLink({ publisherId: "1l1007802", campaignId: "1111l13" }),
    /HTTP 503/
  );
  assert.equal(postAttempts, 1, "mutating POST must NOT be retried on 503");

  const jobOut = await client.getJobV1("job123", { includeOutput: true });
  assert.deepEqual((jobOut as any).output, { processed: 1, errors: [] });

  await assert.rejects(
    client.getJobV1("evil", { includeOutput: true }),
    /Refusing to follow cross-origin/
  );

  process.env.PARTNERIZE_ENABLE_WRITES = "false";
  store.close();
});

test("yield profile tolerates 404/403 on optional sub-endpoints, propagates 401; PATCH empty guard & website PUT fetch-then-merge", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  process.env.PARTNERIZE_ENABLE_WRITES = "true";

  const { fetchFn, calls } = mockFetch((url, init) => {
    if (url.includes("/commissions/active")) return jsonResponse({ commissions: [] });
    if (url.includes("/commissions/tier") || url.includes("/attribution")) {
      return jsonResponse({ error: { message: "Not found" } }, 404);
    }
    if (url.includes("/website") && (!init?.method || init.method === "GET")) {
      return jsonResponse({
        websites: [
          {
            website: {
              website_id: "w1",
              website_url: "https://greece.example.com",
              website_name: "Greece Example",
              website_country: "GR",
              website_type: 2,
              website_vertical: 7,
              active: "y",
            },
          },
        ],
      });
    }
    if (url.includes("/website") && init?.method === "PUT") {
      return jsonResponse({ updated: true });
    }
    return jsonResponse({});
  });

  const client = new PartnerizeClient(store, fetchFn);
  const profile = await client.getCampaignYieldProfile({
    publisherId: "1l1007802",
    campaignId: "1111l13",
    includeAllBreakdowns: true,
    refresh: true,
  });
  assert.equal(profile.attribution, null);
  assert.equal(profile.tieredCommissions, null);
  assert.ok((profile as any).unavailableEndpoints.length >= 2);

  // Empty PATCH guards
  await assert.rejects(
    client.updateTrackingLink({ publisherId: "1l1007802", linkId: "l1" }),
    /at least one field/
  );
  await assert.rejects(
    client.mutatePartnerizeTag({ publisherId: "1l1007802", action: "update_tag", tagId: "t1" }),
    /at least one field/
  );

  // TQ schema validation enforced inside PartnerizeClient
  await assert.rejects(
    client.createTransactionQueries({
      publisherId: "1l1007802",
      queries: [{ camref: "hrDu67", transactionQueryType: "untracked", conversionReference: "ORD-1" }],
      dryRun: true,
    }),
    /conversionValue is required/
  );

  // Website PUT fetch-then-merge preserves website_country, website_type, website_vertical
  await client.mutatePartnerWebsites({
    publisherId: "1l1007802",
    action: "update",
    websites: [{ website_id: "w1", website_name: "Greece Example Official" }],
  });
  const putCall = calls.find((c) => c.method === "PUT" && c.url.includes("/website"));
  assert.equal(putCall?.body.websites[0].website_name, "Greece Example Official");
  assert.equal(putCall?.body.websites[0].publisher_id, "1l1007802");
  assert.equal(putCall?.body.websites[0].website_country, "GR");
  assert.equal(putCall?.body.websites[0].website_type, 2);
  assert.equal(putCall?.body.websites[0].website_vertical, 7);

  process.env.PARTNERIZE_ENABLE_WRITES = "false";
  store.close();
});

test("P2 endpoints: conversion_item.csv parser, redacted payment_detail + doctor, direct v3 & v1 custom terms", async () => {
  const store = new PartnerizeSqliteStore(":memory:");
  const sampleCsv = [
    "conversion_id,currency,meta_item_origin,meta_item_dest,meta_item_cabin_code,voucher_codes",
    'c1,EUR,ATH,JTR,Y,"SAVE10,SUMMER"',
  ].join("\n");

  const { fetchFn } = mockFetch((url) => {
    if (url.includes("/reporting/export/export/conversion_item.csv")) {
      return new Response(sampleCsv, { status: 200, headers: { "Content-Type": "text/csv" } });
    }
    if (url.endsWith("/user/publisher/1l1007802")) {
      return jsonResponse({
        publisher: {
          account_name: "demo_publisher",
          default_currency: "USD",
          reporting_timezone: "UTC",
          network_status: "a",
        },
      });
    }
    if (url.endsWith("/user/publisher/1l1007802/payment_detail")) {
      return jsonResponse({
        payment_details: [
          {
            payment_detail: {
              publisher_payment_detail_set_id: "pd1",
              currency: "EUR",
              suspended: "y",
              payment_detail_values: {
                account_number: "1234567890",
                routing_number: "021000021",
                bank_name: "Demo Bank",
              },
            },
          },
        ],
      });
    }
    if (url.endsWith("/v3/partner/campaign-terms-and-conditions/term99")) {
      return jsonResponse({ data: { id: "term99", locale: "en_us", content: "<p>Terms</p>" } });
    }
    if (url.endsWith("/user/publisher/1l1007802/campaign/custom_terms/ct42")) {
      return jsonResponse({ custom_terms: [{ campaign_custom_terms_and_conditions_id: "ct42" }] });
    }
    return jsonResponse({});
  });

  const client = new PartnerizeClient(store, fetchFn);

  const exported = await client.exportConversionItemsCsv({
    publisherId: "1l1007802",
    startDate: "2026-11-01",
    endDate: "2026-12-01",
  });
  assert.equal(exported.rowCount, 1);
  assert.equal((exported as any).rows[0].meta_item_origin, "ATH");
  assert.equal((exported as any).rows[0].meta_item_dest, "JTR");
  assert.equal((exported as any).rows[0].voucher_codes, "SAVE10,SUMMER");

  const doctor = await client.runDoctor({ publisherId: "1l1007802", refresh: true });
  assert.equal(doctor.partnerProfile.defaultCurrency, "USD");
  assert.equal(doctor.paymentHealth.suspendedCount, 1);
  assert.equal(doctor.healthy, false);

  const paymentDetails = await client.listPaymentDetails({ publisherId: "1l1007802" });
  const serialized = JSON.stringify(paymentDetails);
  assert.ok(!serialized.includes("1234567890"), "account_number must be redacted");
  assert.ok(!serialized.includes("021000021"), "routing_number must be redacted");
  assert.ok(serialized.includes("Demo Bank"), "non-sensitive bank_name preserved");

  // Direct unit check on redactPaymentDetails
  const redacted = redactPaymentDetails({ payment_detail_values: { iban: "DE89370400440532013000" } });
  assert.match(redacted.payment_detail_values.iban, /^\[REDACTED\*\*\*3000\]$/);

  const v3Term = await client.getCampaignTermsByIdV3({ termsId: "term99" });
  assert.equal((v3Term.data as any).data.id, "term99");

  const v1Custom = await client.getCustomTermsV1({ publisherId: "1l1007802", customTermsId: "ct42" });
  assert.equal((v1Custom.data as any).custom_terms[0].campaign_custom_terms_and_conditions_id, "ct42");

  store.close();
});
