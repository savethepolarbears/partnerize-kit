# partnerize-kit — Partnerize API CLI & MCP Server

[![CI](https://github.com/savethepolarbears/partnerize-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/savethepolarbears/partnerize-kit/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/partnerize-kit?logo=npm&color=CB3837)](https://www.npmjs.com/package/partnerize-kit)
[![npm downloads](https://img.shields.io/npm/dm/partnerize-kit?logo=npm&color=CB3837)](https://www.npmjs.com/package/partnerize-kit)
[![Official MCP Registry](https://img.shields.io/badge/MCP%20Registry-active-6E40C9?logo=anthropic&logoColor=white)](https://registry.modelcontextprotocol.io/v0/servers?search=partnerize-kit)
[![Node.js >= 22.18](https://img.shields.io/badge/node-%3E%3D22.18.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![MCP Server](https://img.shields.io/badge/MCP-15%20Tools-blueviolet)](server.json)
[![OpenAPI 1.4.99](https://img.shields.io/badge/Partnerize%20OpenAPI-1.4.99-0A66C2)](docs/REPORT-ANALYSIS.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Unified, zero-native-dependency TypeScript CLI (`pz`) and stdio Model Context Protocol server (`pz-mcp`) for the **Partnerize Partners API** (`v1`, `v2`, `v3`, and Reporting under `https://api.partnerize.com`):

- **`pz` CLI** — deterministic flags, machine-readable JSON stdout, `--describe` schema introspection, structured `--json` stderr errors, and semantic exit codes (`0`–`5`) for cron jobs, CI, and coding agents.
- **`pz-mcp` stdio MCP Server** — 15 cleanly segmented Model Context Protocol tools (**10 read-only**, **4 additive/update writes**, **1 isolated destructive tool**) for **Claude Code**, **OpenAI Codex**, **OpenCode**, **Google Antigravity**, **Claude Desktop**, and **Cursor**.

Both surfaces share a single hardened local SQLite state file (`~/.cache/partnerize-kit/state.sqlite`, plus `-wal`/`-shm` locked to `0600`) with read caching, **dual rate-limit pools** (REST + token-cost-aware v3 Analytics) with `X-RateLimit-*` telemetry, and an **immutable SQLite mutation audit ledger** for every dry-run and live write.

Built and verified against the official Partnerize Partners API OpenAPI **1.4.99** specification. See [docs/REPORT-ANALYSIS.md](docs/REPORT-ANALYSIS.md) for the claim-by-claim spec verification and security/bug remediation log, or [llms.txt](llms.txt) for a concise LLM-readable summary.

```mermaid
flowchart LR
  Agents["AI Hosts (Claude Code / Codex / OpenCode / Antigravity / Claude Desktop / Cursor)"] --> MCP["pz-mcp (15 Guardrailed MCP Tools)"]
  Automation["Terminal / CI / Cron / Scripts"] --> CLI["pz CLI (JSON stdout, Exit Codes 0-5)"]
  MCP --> Core["Shared TypeScript Core (PartnerizeClient + Zod v4)"]
  CLI --> Core
  Core --> Store["Hardened 0600 SQLite (Cache + Dual Rate-Limit Pools + Mutation Ledger)"]
  Core --> API["Partnerize Partners API (v1 / v2 / v3 / Reporting)"]
  Core --> Prf["Zero-Quota prf.hn Deep-Link Builder"]
```

---

## Key Capabilities

### Read, Analytics & Diagnostics

- **Account Diagnostics (`pz doctor` / `pz_doctor_and_diagnostics`)**: Verifies API credentials via `GET /user/publisher/{id}`, reports `reporting_timezone`, `default_currency`, and `network_status`, flags suspended payout sets in `/payment_detail` (with bank account, routing, IBAN, SWIFT, and tax identifiers redacted before caching or output), and checks local `.env` / SQLite `0600` permissions.
- **Participations & Campaigns**: v3 Participations (`camref` extraction, `fields[]`/`status[]` filters, T&C-blocked counter), v1 campaign flags (`tq_enabled`, `cookie_period`, `customTermsId`), v3 My Brands, and `camref` CSV.
- **Brand Discovery & Terms**: Brand Discovery v2 with case-insensitive client-side search filtering, pending Invitations v2, v2 combined terms, v3 terms search, direct v3 terms lookup (`GET /v3/partner/campaign-terms-and-conditions/{id}`), v1 custom terms lookup (`GET /user/publisher/{id}/campaign/custom_terms/{custom_terms_id}`), and v3 acknowledgments.
- **Campaign Yield Profile**: v2 `commissions/{active,default,campaign,promotion,tier,voucher}` + `attribution` (resilient to `404`/`403` on optional sub-endpoints while surfacing `401`/`429`), plus v1 vouchers, creatives, product feeds, and commission groups.
- **v3 Analytics OLAP Engine**: All 12 endpoints (`POST /v3/partner/analytics/{clicks,conversions,impressions}/{count,explode,timeseries,filter}`) with strict `additionalProperties: false` bodies, `dataSource`-aware `interval.field` validation, **token-cost-aware rate limiting** (2–15 tokens/query based on endpoint + date span), live FX `output_currency`, comparisons, `X-Total-Row-Count`, and `X-Approximate-Metrics`.
- **Multi-Currency v1 Reporting & Travel Basket Exports**:
  - Cursor-paginated conversions (`conversion.json`) and clicks (`click.json`) with BigInt **per-currency** `batchSumByCurrency` (never adding EUR + JPY + USD into one scalar).
  - Item-level CSV exports (`GET /reporting/export/export/conversion_item.csv`) parsed into JSON rows or saved raw via `--out`, exposing travel metadata (`meta_item_origin`, `meta_item_dest`, `meta_item_cabin_code`, `meta_item_departure_date`, `meta_item_return_date`, `voucher_codes`).
- **Automated Dispute Candidate Scanner (`pz tq:scan`)**: Paginates across `nextCursorId` pages of rejected conversions (`was_disputed === false`), supports `currencies[]` filtering, recovers zeroed order-level commissions via item commissions or v1 default campaign rates, and emits ready-to-file Transaction Query payloads.
- **Deterministic `prf.hn` Deep-Link Builder (Zero API Quota)**: Enforces Partnerize's segment sequence (`camref → creativeref → pubref → ar → destination`), honors `PARTNERIZE_DEFAULT_SITE`, rejects unknown `--site` typos, and automatically percent-encodes destination URLs containing `?query` or `#fragment`.

### Guardrailed Writes (All Journaled to `mutation_log`)

1. **Tracking Shortlinks**: Create (`POST`) and update/retarget (`PATCH`, with `--pubref` support and empty-patch guard) `/v2/publishers/{id}/links`.
2. **Program Onboarding**: v2 campaign requests (`{ campaign_requests: [{ advertiser_id, campaign_id }] }`) with paginated Discovery auto-resolution past 200 brands, invitation accept/decline (`{ campaign_ids }`), and v3 T&C acknowledgment (unblocks HTTP `403` code `f0b71be3-…`).
3. **Commission Recovery**: Batch Transaction Queries (`/user/publisher/{id}/tq/create`) validated via shared Zod schema across CLI, MCP, and client, plus async job output retrieval (`pz job --id <id> --include-output` with same-origin SSRF protection).
4. **Portfolio Provisioning**: Partner Websites (SSL validate, create, fetch-then-merge update preserving country/type/vertical, delete) and v3 Partnerize Tags & Tag Features (create, update, delete, enable/disable feature).

### Security & Safety Model

- **Writes are disabled by default** (`PARTNERIZE_ENABLE_WRITES=false`). Every mutation supports `--dry-run` / `dryRun: true` previews journaled to SQLite without calling Partnerize.
- **Destructive actions are double-gated & isolated**: Invitation declines, TQ deletes, website/tag deletes, and tag feature disables require `PARTNERIZE_ALLOW_DESTRUCTIVE=true` **and** per-call `--confirm` / `confirm: true`. In MCP, they live exclusively in `pz_delete_or_decline` (`destructiveHint: true`), keeping all additive write tools (`destructiveHint: false`) and read tools (`readOnlyHint: true`) cleanly separated.
- **Hardened local state & network transport**: SQLite `.sqlite`, `-wal`, and `-shm` files are locked to `0600`; `PARTNERIZE_BASE_URL` enforces HTTPS for all non-localhost targets; `payment_detail` banking identifiers are redacted before caching; read/analytics transient `5xx` retries never fire on mutating writes.

---

## Requirements

- **Node.js `>=22.18.0`** (uses built-in `node:sqlite` — zero native C++ addons or compilation).
- Partnerize API credentials from **Partnerize Console → Settings → Account Settings**: User Application Key (Basic Auth username) + User API Key (Basic Auth password).

---

## Quickstart

### Install from npm (recommended)

```bash
# Install the `pz` CLI and `pz-mcp` server globally
npm install -g partnerize-kit

# Or launch the stdio MCP server directly with zero clone/build
npx -y partnerize-kit
```

Set your credentials in a `0600` `.env` file (or export `PARTNERIZE_APPLICATION_KEY`, `PARTNERIZE_USER_API_KEY`, and `PARTNERIZE_DEFAULT_PUBLISHER_ID`), then run:

```bash
# Verify credentials, timezone, payout health & local 0600 security
pz doctor

# List active & pending-terms participations
pz participations --status a,t

# Build a deterministic deep link (auto-encodes ?query and #fragment)
pz deeplink --site greece-main --camref 1101l9876 --pubref oia-hotels-cta \
  --url "https://merchant.example/hotels?city=oia#suites"

# Run v3 Analytics OLAP query (EUR conversion breakdown)
pz analytics --source conversions --endpoint explode \
  --start 2026-11-01 --end 2026-12-11 \
  --group campaign,publisher_reference --currency EUR --top 25

# Export travel item-level CSV metadata as JSON
pz conversions:export --start 2026-11-01 --end 2026-12-11 --currency EUR --limit 200

# Scan rejected conversions across all pages for commission recovery candidates
pz tq:scan --currency EUR --min-commission 5

# Preview a write without touching Partnerize (logged to SQLite mutation_log)
pz links:create --campaign 4d36c720be593 --url "https://merchant.example/deal" --pubref hero-cta --dry-run
pz status
```

### Build from source (contributors)

```bash
git clone https://github.com/savethepolarbears/partnerize-kit.git
cd partnerize-kit
npm install
cp .env.example .env && chmod 600 .env   # add keys, sites, write policy
npm run build
npm link                                 # links `pz`, `pz-mcp`, and `partnerize-kit`
```

---

## CLI Reference (`pz`)

| Category | Commands |
|---|---|
| **Diagnostics & Meta** | `status`, `doctor`, `job --id <id> [--include-output]`, `ref --type <t>`, `deeplink`, `mcp`, `--describe`, `--version` |
| **Discovery & Yield** | `participations [--v1]`, `brands`, `discover [--search]`, `invitations`, `terms [--v3] [--terms-id] [--custom-terms-id]`, `yield --campaign <id> [--all]`, `vouchers`, `feeds` |
| **Analytics & Reporting** | `analytics` (`--filter`, `--order`, `--interval-field`, `--timezone`, `--zerofill`), `conversions`, `conversions:export [--raw] [--out]`, `tq:scan`, `tq:list`, `financials [--selfbills] [--payment-details]` |
| **Links, Sites & Tags (Read)** | `links`, `websites`, `websites:validate --url <url>`, `tags [--catalog]` |
| **Guardrailed Writes** | `links:create`, `links:update`, `campaigns:apply`, `invitations:accept\|decline`, `terms:ack`, `tq:create`, `tq:delete`, `websites:create\|update\|delete`, `sites:sync`, `sites:migrate-file`, `tags:create\|update\|delete`, `tags:enable-feature\|disable-feature` |

**Agent-friendly CLI contracts:** Pass `--json` (or `PARTNERIZE_JSON_ERRORS=true`) for structured stderr error objects with semantic exit codes: `0` success, `1` general error, `2` usage/validation error, `3` precondition blocked, `4` auth/permission (`401`/`403`), `5` transient/rate-limit (`429`/`5xx`/network).

---

## MCP Tools (`pz-mcp` — 15 Tools)

| Tool | Category | Annotations | Purpose |
|---|---|---|---|
| `pz_status_and_audit_log` | Read | `readOnly: true` | Site aliases, dual-pool rate-limit telemetry, SQLite mutation ledger |
| `pz_doctor_and_diagnostics` | Read | `readOnly: true` | Credential check, timezone/currency, suspended payout alerts (redacted), `0600` audit |
| `pz_list_participations` | Read | `readOnly: true` | v3 participations, v1 campaign flags, v3 my-brands, camref CSV |
| `pz_discover_brands_and_invites` | Read | `readOnly: true` | Discovery (client-side search), invitations, v2/v3 terms, direct terms by ID, custom terms v1 |
| `pz_get_campaign_yield_profile` | Read | `readOnly: true` | Active/default/rule/promo/tier/voucher commissions, attribution, creatives, feeds |
| `pz_query_analytics_v3` | Read | `readOnly: true` | v3 Analytics OLAP across all 12 endpoints with token-cost throttling |
| `pz_get_conversions_and_clicks` | Read | `readOnly: true` | Multi-currency conversions, item CSV exports, clicks, TQ list, multi-page dispute scanner |
| `pz_get_financials_and_selfbills` | Read | `readOnly: true` | Payment summary, balances, self-bill invoices, redacted payment details |
| `pz_list_links_websites_and_tags` | Read | `readOnly: true` | Links, websites, **website SSL validation**, tags/features, jobs (with output), reference tables |
| `pz_build_prf_deeplink` | Read (local) | `readOnly: true` | Deterministic `prf.hn` deep-link builder (zero API calls) |
| `pz_mutate_tracking_link` | Write | `destructive: false` | Create (`POST`) or update (`PATCH`) v2 tracking shortlinks |
| `pz_onboard_campaigns_and_terms` | Write | `destructive: false` | Apply to campaigns, accept invitations, acknowledge v3 T&Cs |
| `pz_mutate_transaction_queries` | Write | `destructive: false` | File batch Transaction Queries (shared Zod validation) |
| `pz_mutate_websites_and_tags` | Write | `destructive: false` | Single/batch website onboarding (validate, dedupe, sync), website update (fetch-then-merge), local site-registry sync, tags & features |
| `pz_delete_or_decline` | Destructive | `destructive: true` | Isolated destructive tool: decline invitations, delete TQ/website/tag, disable tag feature |

---

## Registering with Your AI Agent Host

For a standalone plugin with two shared skills, run `npm run plugin:check` then `npm run plugin:pack`. Follow the [local plugin guide](PLUGIN.md) for installation, offline checks and regression review. Choose either a plugin or a direct MCP registration per client.

Copy-pasteable configurations for **Claude Code**, **OpenAI Codex**, **OpenCode**, **Google Antigravity**, and **Claude Desktop** are in [docs/PROVIDERS.md](docs/PROVIDERS.md) (templates under [`examples/`](examples/)).

Quick setup for **Claude Code** (via npm):

```bash
claude mcp add -s user partnerize \
  -e PARTNERIZE_ENV_FILE=/ABSOLUTE/PATH/TO/.env \
  -- npx -y partnerize-kit
```

Or point directly at a local checkout (`node --disable-warning=ExperimentalWarning /ABSOLUTE/PATH/TO/partnerize-kit/dist/mcp.js`).

---

## Configuration

See [`.env.example`](.env.example):

- `PARTNERIZE_APPLICATION_KEY`, `PARTNERIZE_USER_API_KEY` — HTTP Basic Auth credentials
- `PARTNERIZE_DEFAULT_PUBLISHER_ID` — fallback publisher/partner ID
- `PARTNERIZE_SITES_JSON` / `PARTNERIZE_SITES_FILE`, `PARTNERIZE_DEFAULT_SITE` — multi-site alias router (`alias -> { publisherId, websiteId?, domain, pubrefPrefix? }`)
- `PARTNERIZE_ENABLE_WRITES`, `PARTNERIZE_ALLOW_DESTRUCTIVE` — write safety policy (both default `false`)
- `PARTNERIZE_TPS_LIMIT`, `PARTNERIZE_ANALYTICS_TPS_LIMIT` — local pacing for REST & Analytics pools
- `PARTNERIZE_STATE_DB_PATH`, `PARTNERIZE_ENV_FILE`, `PARTNERIZE_BASE_URL` (HTTPS enforced for non-localhost)

---

## Common Workflows & FAQ

- **How do I query the Partnerize v3 Analytics API from the CLI or Claude?**
  Use `pz analytics --source conversions --endpoint explode --start 2026-11-01 --end 2026-12-11 --group campaign,publisher_reference --currency EUR` or the `pz_query_analytics_v3` MCP tool. `partnerize-kit` enforces OpenAPI `1.4.99` `additionalProperties: false` schemas, validates `interval.field` per `dataSource`, and throttles requests using token-cost estimation (2–15 tokens/query) to prevent `429` bursts.
- **How do I build Partnerize `prf.hn` deep links without spending API quota?**
  Use `pz deeplink` or `pz_build_prf_deeplink`. Links are generated deterministically offline in strict Partnerize segment order (`camref → creativeref → pubref → ar → destination`), automatically percent-encoding `?query` and `#fragment` URLs and applying your site's `pubrefPrefix`.
- **How do I recover rejected Partnerize commissions (Transaction Queries)?**
  Run `pz tq:scan --currency EUR --min-commission 5` (or `pz_get_conversions_and_clicks` with `mode: "scan_dispute_candidates"`) to paginate all rejected, undisputed conversions—even when order-level commission was zeroed out—and generate ready-to-file payloads for `pz tq:create` / `pz_mutate_transaction_queries`.
- **How do I batch onboard publisher websites without committing my domain list to git?**
  Use `pz websites:create --urls https://site1.example,https://site2.example --validate --sync-sites` (or `pz_mutate_websites_and_tags` with `action: "onboard_websites"`). `partnerize-kit` validates SSL, deduplicates against your existing account websites, and syncs aliases into a hot-reloadable `0600` JSON file outside git (`PARTNERIZE_SITES_FILE`, default `~/.cache/partnerize-kit/sites.json`).

---

## Development & Testing

```bash
npm run typecheck
npm test          # builds and runs credential-free mocked-fetch + CLI + MCP stdio + manifest tests
npm run build
```

Architecture: `src/core/` (`config`, `deeplink`, `errors`, `schemas`, `site-registry`, `sqlite-store`, `partnerize-client`) is the shared core library; `src/cli.ts` and `src/mcp-server.ts` are thin surfaces over it.

---

## Community & Metadata

- **Official MCP Registry manifest**: [`server.json`](server.json) (`io.github.savethepolarbears/partnerize-kit`)
- **Glama listing manifest**: [`glama.json`](glama.json)
- **LLM index**: [`llms.txt`](llms.txt)
- **Security & Contributing**: [`SECURITY.md`](SECURITY.md) · [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)

---

## License

MIT — see [LICENSE](LICENSE). Not affiliated with or endorsed by Partnerize. Partnerize and related marks belong to their respective owners.
