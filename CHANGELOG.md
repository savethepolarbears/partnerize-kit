# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.2.0] - 2026-12-11

Batch website onboarding, Partnerize reference lookups (`vertical` / `website_types`), and zero-restart local site-registry sync.

### Added

- **Idempotent batch website onboarding (`PartnerizeClient.onboardPartnerWebsites`)**: Deduplicates input domains, skips domains already registered on the publisher account (`skipExisting: true`), optionally pre-validates URLs via `POST /user/publisher/website/validate` (`validateFirst: true`), creates remaining websites in one batch `POST /user/publisher/{id}/website`, and optionally syncs the local site registry (`syncSites: true`).
- **Hot-reloadable local site registry (`src/core/site-registry.ts`)**: `syncSitesRegistryFromWebsites`, `writeSitesRegistry`, and `migrateSitesToFile` write `0600` JSON atomically to `PARTNERIZE_SITES_FILE` (default `~/.cache/partnerize-kit/sites.json`, outside any git repo so running MCP hosts hot-reload immediately without restarting) with atomic `.env` `PARTNERIZE_SITES_JSON` fallback.
- **CLI & MCP parity**:
  - `pz websites:create` now supports single (`--url`) and batch (`--urls`, `--file`) onboarding plus `--website-type`, `--vertical`, `--primary`, `--alias`, `--prefix`, `--validate`, and `--sync-sites`.
  - New CLI commands `pz sites:sync` and `pz sites:migrate-file`.
  - `pz_mutate_websites_and_tags` adds `operation: "onboard_websites"` (batch array) and `operation: "sync_sites_registry"`.
- **New reference endpoints**: `vertical` (`GET /reference/vertical`) and `website_types` (`GET /reference/v1/website-types`) added to `pz ref` and `pz_list_links_websites_and_tags`.

### Fixed

- Auto-injects required `publisher_id` inside every `websites[]` item sent to `POST` / `PUT /user/publisher/{publisher_id}/website` per OpenAPI 1.4.99 `Partner_Websites`.
- Hardened `.gitignore` to exclude local site registry files (`sites.json`, `partnerize-sites.json`, `*.sites.json`, `.env.*`) and neutralized example domains in `.env.example` and tests.

## [2.1.0] - 2026-12-11

Hardening, OpenAPI 1.4.99 audit remediation, and CLI/MCP best-practices release.

### Fixed (P0 Critical)

- **MCP stdio graceful shutdown (`src/mcp-server.ts`)**: Replaced the optional-chaining short-circuit `maybeHandle?.close?.().finally(...)` with `Promise.resolve(maybeHandle?.close?.()).finally(...)`, added idempotent shutdown guards for `SIGINT`/`SIGTERM`, `beforeExit`/`exit` WAL checkpointing, `stdin` EOF teardown, and `stderr` transport error logging.
- **Multi-currency accounting & rejected-commission recovery (`src/core/partnerize-client.ts`)**: Replaced flat unitless `batchSum` with currency-grouped `batchSumByCurrency` (`mixedCurrencies: true`, `batchSum: null` when multiple currencies exist); upgraded `scanRejectedDisputeCandidates` to paginate across `nextCursorId` pages, accept `currencies[]`, and recover zeroed order-level rejected commissions from item commissions or v1 campaign default commission rates/values.
- **`prf.hn` deep-link encoding, default site routing & ID regex split (`src/core/deeplink.ts`, `src/core/config.ts`, `src/cli.ts`, `src/mcp-server.ts`)**: Auto-percent-encodes `destinationUrl` whenever `?query` or `#fragment` is present (preventing browser fragment stripping and query param leakage onto `prf.hn`), honors `PARTNERIZE_DEFAULT_SITE` and throws on unknown `--site` aliases, validates `trackingDomain` origin, and splits `PZ_ID_REGEX` (no `|`) from `PZ_INVITATION_ID_REGEX`.

### Fixed (P1 Contract, Rate-Limit & Security)

- **v3 Analytics `interval.field` validation**: Rejects conversion-only date fields (`approved_at`, `status_updated_at`, `check_in_date`, `check_out_date`) on `clicks` and `impressions` pre-flight across client and MCP schemas.
- **Token-cost-aware Analytics rate limiting & stale header guard (`src/core/sqlite-store.ts`, `src/core/partnerize-client.ts`)**: Estimates Analytics query token cost (2–15 tokens by endpoint + date span + comparisons), backs off whenever `remaining < queryCost`, and skips `rate_limits` writes when responses omit `X-RateLimit-*` headers.
- **Brand Discovery client-side search & paginated `advertiser_id` resolution**: Stops sending undocumented `?search=` to `/discovery/advertisers`, filters advertiser/campaign fields client-side, and paginates past index 200 in `createCampaignRequests`.
- **SQLite `-wal`/`-shm` `0600` hardening, cache hygiene & range invalidation**: Applies `0600` permissions *after* `PRAGMA journal_mode = WAL` to `.sqlite`, `-wal`, and `-shm`; sweeps expired `api_cache` rows on startup; caches prepared statements; replaces `LIKE` prefix invalidation with B-tree range bounds (immune to `_` wildcards); invalidates v1 campaign cache on onboarding writes.
- **Transient `5xx` retries & same-origin v1 job output**: Adds bounded jittered retries on `500`/`502`/`503`/`504` and network errors strictly for `GET` and v3 Analytics queries (never mutating writes); adds `getJobV1(id, { includeOutput: true })` with same-origin SSRF validation.
- **Yield profile resilience & empty `PATCH`/`PUT` guards**: Swallows only `404`/`403` on optional yield sub-endpoints while propagating `401`/`429`; rejects empty `PATCH` bodies on `updateTrackingLink` and `update_tag`; adds fetch-then-merge on `mutatePartnerWebsites(update)` so partial updates preserve existing metadata.
- **HTTPS Base URL guard**: Enforces `https://` on `PARTNERIZE_BASE_URL` for non-localhost endpoints so Basic Auth headers are never sent over cleartext HTTP.
- **3-tier MCP tool separation**: Moved `validate_website` to read-only `pz_list_links_websites_and_tags`, set `destructiveHint: false` on all 4 additive write tools, and isolated all 5 destructive operations in `pz_delete_or_decline` (`destructiveHint: true`).

### Added (P2 Monetization, Diagnostics & CLI/MCP DX)

- **Travel item CSV export**: `GET /reporting/export/export/conversion_item.csv` (`pz conversions:export` and `pz_get_conversions_and_clicks` `mode="export_conversion_items_csv"`) with RFC-4180 CSV parser exposing `meta_item_origin`, `meta_item_dest`, `meta_item_cabin_code`, `meta_item_departure_date`, `meta_item_return_date`, and `voucher_codes`.
- **Account diagnostics (`pz doctor` / `pz_doctor_and_diagnostics`)**: Checks `GET /user/publisher/{id}` + redacted `GET /user/publisher/{id}/payment_detail` (redacting account/routing/IBAN/SWIFT/tax fields before caching) + local `.env` / SQLite `0600` audit.
- **Direct terms lookup**: `GET /v3/partner/campaign-terms-and-conditions/{id}` and `GET /user/publisher/{id}/campaign/custom_terms/{custom_terms_id}`.
- **CLI parity & agent UX**: Enforces shared `TqItemSchema` + strict numeric parsing on `pz tq:create`; forwards `--pubref` on `pz links:update`; defaults `groupBy` on `pz analytics --endpoint filter`; adds `--filter`, `--order`, `--interval-field`, `--timezone`, `--zerofill`, `--creativeref`, `--adref`, `--encode-destination`, `--raw-destination`, `--include-output`, `--version`, `--describe`, `--json` structured stderr errors, semantic exit codes (`0`–`5`), and the 5 missing write subcommands (`websites:update`, `websites:delete`, `tags:update`, `tags:delete`, `tags:disable-feature`).
- **MCP output truncation guard & server instructions**: Caps tool text responses at 50,000 chars with actionable pagination guidance and adds `McpServer` `instructions`.

## [2.0.0] - 2026-12-11

OpenAPI 1.4.99 contract-corrected initial release. See `docs/REPORT-ANALYSIS.md` for the full audit.

### Added

- v3 Analytics engine (`pz analytics` / `pz_query_analytics_v3`): strict per-endpoint bodies (`additionalProperties: false`), `scope: {partner}`, separate `partnerize:analytics` rate-limit pool with `X-RateLimit-*` telemetry, `X-Total-Row-Count`/`X-Approximate-Metrics` passthrough, date expansion, comparisons, FX `output_currency`.
- v3 Participations discovery with `fields[]`/`camref` extraction and T&C-blocked counting; v3 My Brands; camref CSV; v1 campaign flags retained for `tq_enabled`/`cookie_period`.
- Spec-exact v2 writes: campaign requests `{campaign_requests:[{advertiser_id, campaign_id}]}` with Discovery-based advertiser auto-resolution; invitations `{campaign_ids}`.
- v3 Campaign T&C acknowledgment write (unblocks 403 code `f0b71be3-…`).
- Transaction Queries with spec field names (`transaction_query_type`), async job response passthrough + `GET /job/{id}` polling, per-type MCP-schema guardrails, and the rejected-conversion **Dispute Candidate Scanner**.
- Full v2 commission set (`active/default/campaign/promotion/tier/voucher` + `attribution`) as a unified Campaign Yield Profile.
- Cursor-paginated v1 reporting with required `start_date` defaulting, `statuses[]`/`currency[]`/`multipivot[...]` params, hypermedia cursor extraction, BigInt batch sums.
- Financial snapshot (payment summary / available commission / payable), self-bills, Partner Websites CRUD + SSL validation, v3 Tags & Features CRUD, reference tables.
- `node:test` contract suite (9 tests, mocked fetch).
