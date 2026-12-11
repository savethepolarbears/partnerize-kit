# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.0] - 2026-12-11

OpenAPI 1.4.99 contract-corrected release. See `docs/REPORT-ANALYSIS.md` for the full audit.

### Added

- v3 Analytics engine (`pz analytics` / `pz_query_analytics_v3`): strict per-endpoint bodies (`additionalProperties: false`), `scope: {partner}`, separate `partnerize:analytics` rate-limit pool with `X-RateLimit-*` telemetry, `X-Total-Row-Count`/`X-Approximate-Metrics` passthrough, date expansion, comparisons, FX `output_currency`.
- v3 Participations discovery with `fields[]`/`camref` extraction and T&C-blocked counting; v3 My Brands; camref CSV; v1 campaign flags retained for `tq_enabled`/`cookie_period`.
- Spec-exact v2 writes: campaign requests `{campaign_requests:[{advertiser_id, campaign_id}]}` with Discovery-based advertiser auto-resolution; invitations `{campaign_ids}`.
- v3 Campaign T&C acknowledgment write (unblocks 403 code `f0b71be3-…`).
- Transaction Queries with spec field names (`transaction_query_type`), async job response passthrough + `GET /job/{id}` polling, per-type MCP-schema guardrails, and the rejected-conversion **Dispute Candidate Scanner**.
- Full v2 commission set (`active/default/campaign/promotion/tier/voucher` + `attribution`) as a unified Campaign Yield Profile.
- Cursor-paginated v1 reporting with required `start_date` defaulting, `statuses[]`/`currency[]`/`multipivot[...]` params, hypermedia cursor extraction, BigInt batch sums.
- Financial snapshot (payment summary / available commission / payable), self-bills, Partner Websites CRUD + SSL validation, v3 Tags & Features CRUD, reference tables.
- `node:test` contract suite (9 tests, mocked fetch) covering deeplink order, strict analytics bodies, write gates, spec-exact write payloads, cursor extraction, and telemetry.

### Changed / fixed vs. the v1 blueprint

- Invitation bodies `{campaign_ids}` (was `{campaigns}`/`{invitations}`); tag feature body `{name, config}` (was `configuration`); tag create `{name, scope:{partner}}` (was `{name, domain, publisher_id}`); TQ type field `transaction_query_type` lowercase enum (was `tq_type`/`Untracked|…`); links create `destination_url` optional per spec (only `campaign_id` required); extensionless v1 paths per spec.
- `prf.hn` destination emitted raw by default, matching Partnerize's server-generated tracking URLs (`encodeDestination` opt-in).
- Fixed `dry_run` column read in `listMutations` (did not compile in the draft).
