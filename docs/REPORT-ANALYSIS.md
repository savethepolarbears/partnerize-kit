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

- Context7: Partnerize (`/websites/api-docs_partnerize`) — same 1.4.99 revision as the local spec; MCP SDK via DeepWiki (annotations + `serveStdio` handle confirmed).
- Built-in websearch returned HTTP 402 (quota); Exa served the official api-docs.partnerize.com pages. Host configs (Claude Code/Codex/OpenCode/Antigravity) were carried over from primary docs fetched during the amazon-creators-kit build.
