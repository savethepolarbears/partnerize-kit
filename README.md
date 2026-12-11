# partnerize-kit

Unified TypeScript core for the **Partnerize Partners API** (v1, v2, v3, and Reporting under `https://api.partnerize.com`) with two entrypoints over one shared implementation:

- **`pz` CLI** — deterministic flags and JSON output for cron jobs, CI, and agent harnesses.
- **`pz-mcp`** — a thin stdio MCP server (13 tools: 9 read-only, 4 guardrailed writes) for Claude Code, Codex, OpenCode, and Antigravity.

Both share one local SQLite state file (`~/.cache/partnerize-kit/state.sqlite`, `0600`) holding read caches, **dual rate-limit pools** (REST + v3 Analytics) with `X-RateLimit-*` telemetry, and an **immutable mutation ledger** for every write (including dry-runs).

Built and verified against the Partnerize Partners API OpenAPI specification **1.4.99** (78 paths). See [docs/REPORT-ANALYSIS.md](docs/REPORT-ANALYSIS.md) for the claim-by-claim audit of the two design reports against the spec, including corrections applied.

## Capabilities

**Read / discovery**

- v3 Participations (`camref` extraction, `fields[]`/`status[]` filters, T&C-blocked detection), v1 campaign flags (`tq_enabled`, `cookie_period`), v3 My Brands, camref CSV
- Brand Discovery v2, pending Invitations v2, v2/v3 Campaign Terms & acknowledgments
- Campaign Yield Profile: v2 `commissions/{active,default,campaign,promotion,tier,voucher}` + attribution, v1 vouchers / creatives / feeds / commission groups
- v3 Analytics OLAP: `POST /v3/partner/analytics/{clicks,conversions,impressions}/{count,explode,timeseries,filter}` with strict `additionalProperties: false` bodies, `scope: { partner }`, live FX `output_currency`, period comparisons, `X-Total-Row-Count` / `X-Approximate-Metrics` header passthrough
- v1 Reporting: cursor-paginated conversions/clicks (required `start_date`, `statuses[]`, `currency[]`, `multipivot[...]`, `cursor_id` extraction from hypermedia), payable, payment summary, available commission, self-bills
- **Dispute Candidate Scanner** (`pz tq:scan`): rejected conversions with `was_disputed === false`, joined to v3 `camref` + v1 `tq_enabled`, emitting ready-to-file TQ payloads
- Deterministic `prf.hn` deep-link builder (zero API calls): `camref → creativeref → pubref → ar → destination`, with site `pubrefPrefix` handling

**Guardrailed writes** (all journaled to `mutation_log`)

1. Tracking shortlinks: create (`POST`) / retarget (`PATCH`) `/v2/publishers/{id}/links`
2. Program onboarding: v2 campaign requests (`{campaign_requests:[{advertiser_id, campaign_id}]}` with advertiser auto-resolution from Discovery) and invitation accept/decline (`{campaign_ids}`)
3. Commission recovery: Transaction Queries (`transaction_query_type: untracked | incorrect_commission | declined`, async v1 job response) + job polling
4. Portfolio provisioning: Partner Websites (validate/create/update/delete) and v3 Partnerize Tags / Tag Features (`{name, scope:{partner}}`, `{name, config}`)

**Safety model**

- Writes are **blocked** unless `PARTNERIZE_ENABLE_WRITES=true`.
- `dryRun: true` previews the exact payload and journals it without touching Partnerize.
- Destructive operations (invitation decline, TQ delete, website/tag/feature delete/disable) additionally require `PARTNERIZE_ALLOW_DESTRUCTIVE=true` **and** per-call `confirm: true` / `--confirm`.
- MCP tools separate cleanly: 9 tools carry `readOnlyHint: true`, 4 mutating tools carry `readOnlyHint: false` so hosts can auto-approve reporting while prompting on writes.

## Requirements

- Node.js `>=22.18.0` (built-in `node:sqlite`; no native dependencies).
- Partnerize credentials from **Console → Settings → Account Settings**: User Application Key (username) + User API Key (password), sent as HTTP Basic Auth. Partnerize IDs are alphanumeric strings (`1l1007802`, `4d36c720be593`, …).

## Quickstart

```bash
git clone <your-fork-or-remote> partnerize-kit
cd partnerize-kit
npm install
cp .env.example .env && chmod 600 .env   # credentials, sites, write policy
npm run build
npm link          # installs `pz` and `pz-mcp`

pz participations --status a,t
pz deeplink --site greece-main --camref 1101l9876 --pubref oia-hotels-cta --url "https://merchant.example/hotels?city=oia"
pz analytics --source conversions --endpoint explode --start 2026-11-01 --end 2026-12-11 --group campaign,publisher_reference --currency EUR --top 25
pz tq:scan --min-commission 5
pz links:create --campaign 4d36c720be593 --url "https://merchant.example/deal" --pubref hero-cta --dry-run
pz status
```

### CLI reference

Reads: `status`, `participations [--v1]`, `brands`, `discover`, `invitations`, `terms [--v3]`, `yield --campaign`, `vouchers`, `feeds`, `analytics`, `conversions`, `tq:scan`, `tq:list`, `financials [--selfbills]`, `links`, `websites`, `tags [--catalog]`, `job --id`, `ref --type`, `deeplink`.

Writes: `links:create`, `links:update`, `campaigns:apply`, `invitations:accept|decline`, `terms:ack`, `tq:create`, `tq:delete`, `websites:validate|create`, `tags:create`, `tags:enable-feature`, plus `pz mcp`.

Run `pz --help` for the full flag list. Multi-site routing: `--site <alias>` (from `PARTNERIZE_SITES_JSON`) or `--publisher-id`.

### MCP tools (13)

| Tool | Hint | Purpose |
|---|---|---|
| `pz_status_and_audit_log` | read | Sites, rate-limit telemetry, mutation ledger |
| `pz_list_participations` | read | v3 participations / v1 campaigns / my-brands / camref CSV |
| `pz_discover_brands_and_invites` | read | Discovery, invitations, v2/v3 terms + acknowledgments |
| `pz_get_campaign_yield_profile` | read | Commissions, attribution, vouchers, creatives, feeds |
| `pz_query_analytics_v3` | read | v3 Analytics OLAP (12 endpoint variants) |
| `pz_get_conversions_and_clicks` | read | Conversions, clicks, TQ list, dispute scan |
| `pz_get_financials_and_selfbills` | read | Payment summary, balances, self-bill invoices |
| `pz_list_links_websites_and_tags` | read | Links, websites, tags, jobs, reference tables |
| `pz_build_prf_deeplink` | read (local) | Deterministic prf.hn URL builder |
| `pz_mutate_tracking_link` | write | Create/update shortlinks |
| `pz_onboard_campaigns_and_terms` | write* | Apply, accept/decline invites, acknowledge T&Cs |
| `pz_mutate_transaction_queries` | write* | Create/delete transaction queries |
| `pz_mutate_websites_and_tags` | write* | Websites + v3 tags/features |

`*` destructive sub-operations are gated as described above.

## Configuration

See `.env.example`: `PARTNERIZE_APPLICATION_KEY`, `PARTNERIZE_USER_API_KEY`, `PARTNERIZE_DEFAULT_PUBLISHER_ID`, `PARTNERIZE_SITES_JSON` (alias → `{publisherId, websiteId?, domain, pubrefPrefix?}`), `PARTNERIZE_DEFAULT_SITE`, `PARTNERIZE_ENABLE_WRITES`, `PARTNERIZE_ALLOW_DESTRUCTIVE`, `PARTNERIZE_TPS_LIMIT` (REST pool pacing), `PARTNERIZE_ANALYTICS_TPS_LIMIT`, `PARTNERIZE_STATE_DB_PATH`, `PARTNERIZE_ENV_FILE`.

## Registering with your agent host

Copy-pasteable configs for **Claude Code**, **Codex**, **OpenCode**, **Antigravity**, and Claude Desktop are in [docs/PROVIDERS.md](docs/PROVIDERS.md) (snippets under `examples/`). Short version (Claude Code):

```bash
claude mcp add -s user partnerize \
  -e PARTNERIZE_ENV_FILE=/ABSOLUTE/PATH/TO/partnerize-kit/.env \
  -- node --disable-warning=ExperimentalWarning /ABSOLUTE/PATH/TO/partnerize-kit/dist/mcp.js
```

## Contract notes worth knowing

- **v3 is strict**: request bodies with unrecognized properties are rejected (`400`, code `7703c766-…`). This kit builds exact endpoint schemas — e.g. Analytics `filter` takes **no** `metrics`, Tags create requires `scope: { partner }`, feature enable takes `{name, config}` (not `configuration`).
- **v1 format suffixes**: extensionless paths per spec, except Reporting which requires `conversion.json` / `click.json`.
- **TQ per-type required fields** enforced by this kit's MCP schema are a guardrail, not spec-published (the OpenAPI TQ item schema is empty; its example shows an `untracked` query with all fields). See analysis doc.
- **`prf.hn` destination is emitted raw by default**, matching Partnerize's own server-generated `tracking_url` examples; `encodeDestination` opts into percent-encoding.

## Development

```bash
npm run typecheck
npm test          # node:test contract suite, mocked fetch — no credentials needed
npm run build
```

Architecture: `src/core/` (`config`, `deeplink`, `sqlite-store`, `partnerize-client`) is the shared library; `src/cli.ts` and `src/mcp-server.ts` are thin surfaces over it.

## License

MIT — see [LICENSE](LICENSE). Not affiliated with Partnerize. Partnerize and related marks belong to their respective owners.
