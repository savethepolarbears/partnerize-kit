# Report analysis: v1 + v2.0 reports vs. OpenAPI 1.4.99

Ground truth used: the local Partnerize Partners API OpenAPI **1.4.99** spec (78 paths, downloaded as `swagger.json`), cross-checked with Context7 (`/websites/api-docs_partnerize`, the hosted copy of the same 1.4.99 docs), DeepWiki (MCP TypeScript SDK), and the official host docs. The v1.0 report's code is treated as superseded by the v2.0 report wherever they conflict; this package ships **v2.0.0** with the corrections below.

## v2.0-report claims verified against the spec ✅

| Claim | Spec evidence |
|---|---|
| Analytics is strict (`additionalProperties: false`), `scope: {partner}` required, separate quota, `X-Total-Row-Count` gated by `include_total_row_count`, `X-Approximate-Metrics` header | All 12 analytics schemas: `additionalProperties: False`; scope `required: ['partner']`, `additionalProperties: False`; count response documents the `X-Approximate-Metrics` header; Context7 confirms `include_total_row_count` returns the `X-Total-Row-Count` header. |
| Per-endpoint required sets differ (count: metrics; explode: metrics+group_by; filter: group_by **without** metrics; timeseries: metrics+interval) | Verified per-endpoint in spec. The client's body builder respects this — locked in by tests (filter drops `metrics`). |
| `output_currency` is conversions-only | Clicks/impressions count schemas lack `output_currency`; conversions schemas have it. |
| Participations `fields[]` enum (13 fields incl. `camref`, `brand_id`), `status[] ∈ {r,a,p,t}` | Exact enum match in spec. |
| Campaign Requests body `{campaign_requests: [{advertiser_id, campaign_id}]}` (both required), 201 | Exact. |
| Invitations accept/decline body `{campaign_ids: [...]}`, 204 | Exact (v1's `{campaigns}`/`{invitations}` bodies were wrong — fixed in v2). |
| TQ create: `transaction_query_type ∈ {untracked, incorrect_commission, declined}`, returns async v1 `job` | `Transaction_Query_Type` enum + spec example (`camref`, `conversion_reference`, `conversion_date_time: "2017-01-01 00:00"`, …) + 200 `job` response example. |
| Bare `/commissions` doesn't exist; subpaths `active` (`?at=`), `default`, `campaign`, `promotion`, `tier`, `voucher` + `attribution` | All present. |
| Conversion report: `start_date` **required**, `statuses[]`, `currency[]`, `multipivot[…]`, cursor pagination, max limit 300 | `start_date` required=true; prose documents cursor + limit=300 max (parameter list omits `limit`/`cursor_id` — see caveats). |
| Tags create requires `{name, scope:{partner}}`; feature enable `{name, config?}` (not v1's `configuration`) | Exact in spec. |
| T&C acknowledgment `{partner_id, campaign_terms_and_conditions_id}`, `additionalProperties: false`; 403 code `f0b71be3-…` | Exact; code documented under v3 403s. |
| Websites: POST anyOf single/`{websites[]}`, PUT `{websites[]}`, DELETE with `{website_id}` body, `/website/validate` | Exact. |
| Basic Auth `base64(application_key:user_api_key)`; `X-RateLimit-*` headers; 429 shapes per version; error code hints `7703c766-…` (unexpected attribute), `39b4b7c2-…` (bad credentials), `3b22ff00-…` (rate limited) | All documented in spec prose. Note spec prints `X-RateLimit-Retry-After` (report also checks `retry-after` fallback — kept). |
| v1 campaign POST "Request Access" is obsolete | Spec summary literally says `(Obsolete)` — joining goes through v2 campaign-requests. |

## Corrections applied to the v2.0 report ⚠️

1. **TypeScript bug**: `r.dryRun` → `r.dry_run` in `listMutations` (did not compile).
2. **`prf.hn` destination encoding**: the report defaults to `encodeURIComponent(destination)`. Official server-generated `tracking_url` examples (Context7/api-docs) emit it **raw** (`destination:http://test.com`). Default changed to raw; `encodeDestination: true` opts in. Segment order (`camref → creativeref → pubref → ar → destination`) matches the examples for the segments they show.
3. **`serveStdio` handle**: DeepWiki (SDK v2) says it returns a `StdioServerHandle` with `close()`; the v2 report relies on that. Earlier Context7 excerpts for SDK 2.0.x described `void`. Handled defensively (works either way) in `startPartnerizeMcpStdio`.
4. **Discovery query params**: spec defines **no** query parameters for `GET /v2/publishers/{id}/discovery/advertisers` (limit/offset/search are our additions following global paging prose). Sent only when set; flagged in code.
5. **Conversion-report params**: spec's parameter list has no `limit`/`cursor_id` (prose documents both, max 300). Kept, documented. `multipivot[{pivot}][]` instantiated as `multipivot[campaign][]` etc. per report.
6. **TQ per-type required fields** (untracked ⇒ value+expected+datetime; incorrect_commission ⇒ expected): **not in the spec** — the TQ item schema is empty and the only example is a fully-populated untracked query. Retained as a kit-side MCP-schema guardrail, explicitly labeled as such. Note the spec example datetime lacks seconds (`2017-01-01 00:00`); our regex allows optional seconds.
7. **v1 extensionless paths** per spec (`/campaign/{status}`, `/voucher`, `/creative`, `/feed`) instead of v1-report `.json` suffixes — except Reporting, where `{format}` is a required path segment (`conversion.json`).

## Claims unverifiable this session ❓

- "Analytics runs 1000× faster" — marketing claim; no spec evidence. The separate rate-limit pool is real (headers), the speedup isn't measurable here.
- Live behavior (auth, participations payload shape beyond spec examples, TQ job lifecycle, discovery auto-resolution shape `advertisers[].campaigns[].id`) — untested without credentials. `npm test` locks request shapes against mocks; run `pz participations --status a` etc. with real keys for live acceptance.
- `advertiser_id` auto-resolution assumes Discovery returns `advertisers[].id` + `campaigns[].id`; spec examples are thin here. Explicit `advertiserId` always works.

## Research notes

- Context7: Partnerize (`/websites/api-docs_partnerize`) — same 1.4.99 revision as the local spec; MCP SDK via DeepWiki and `@modelcontextprotocol/server@2.4.0` installed source (`dist/stdio.mjs`).
- Official Partnerize docs re-verified in v2.1.0 for Analytics dynamic query token costs (2–10+ tokens by endpoint and date span), `clicks`/`impressions` `interval.field` (`"date_time"` only), `GET /reporting/export/export/conversion_item.csv`, `GET /user/publisher/{publisher_id}`, `GET /user/publisher/{publisher_id}/payment_detail`, `GET /v3/partner/campaign-terms-and-conditions/{id}`, `GET /user/publisher/{publisher_id}/campaign/custom_terms/{custom_terms_id}`, and `GET /job/{jobID}` `hypermedia.response` output retrieval.

## v2.1.0 Audit Remediation Summary ✅

All 3 P0 bugs, 7 P1 contract/rate-limit/security issues, and 5 P2 monetization/DX gaps identified in the post-v2.0.0 audit were verified against OpenAPI 1.4.99 and resolved:

- **P0**: Fixed optional-chaining short-circuit in `startPartnerizeMcpStdio` shutdown + added `SIGINT`/`SIGTERM`/`beforeExit`/`stdin` EOF teardown; separated multi-currency sums into `batchSumByCurrency` and added paginated cursor traversal + zeroed-commission recovery in `scanRejectedDisputeCandidates`; auto-percent-encoded `?query`/`#fragment` destinations in `buildPrfDeepLink`, wired `resolveSiteProfileOptional` (honoring `PARTNERIZE_DEFAULT_SITE` and rejecting unknown `--site` typos), and split `PZ_ID_REGEX` from `PZ_INVITATION_ID_REGEX`.
- **P1**: Enforced `dataSource`-aware `interval.field` & `date_time_ranges[].field` validation; added token-cost estimation (`estimateAnalyticsTokenCost`) to Analytics rate-limiting and stopped refreshing stale telemetry when `X-RateLimit-*` headers are absent; added client-side search filtering to `discoverBrands` and multi-page `advertiser_id` resolution to `createCampaignRequests`; applied `0600` chmod after WAL creation to `.sqlite`/`-wal`/`-shm`, added startup expired-cache sweep, cached prepared statements, switched prefix invalidation to primary-key B-tree range bounds, and invalidated v1 campaign cache on onboarding writes; added bounded jittered `5xx` retries strictly for `GET`/Analytics and same-origin SSRF-guarded `job.hypermedia.response` fetching; narrowed yield profile error swallowing to `404`/`403`, added empty `PATCH` guards and fetch-then-merge on `PUT /website`; split MCP tools into 10 read-only (`validate_website` moved here), 4 additive writes (`destructiveHint: false`), and 1 isolated destructive tool (`pz_delete_or_decline`, `destructiveHint: true`).
- **P2**: Shared `TqItemSchema` + strict numeric parsing across CLI/MCP/client; exposed `--pubref` on `links:update`, default `groupBy` + `--filter`/`--order`/`--interval-field`/`--timezone`/`--zerofill` on `analytics`, the 5 missing write CLI subcommands, semantic exit codes (`0`–`5`), `--describe`, `--version`, `--json` structured errors, `pz doctor` + redacted `payment_detail`, `pz conversions:export` (`conversion_item.csv`), and direct v3/v1 terms lookups.

