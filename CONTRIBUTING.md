# Contributing

## Setup

```bash
git clone https://github.com/savethepolarbears/partnerize-kit.git
cd partnerize-kit
npm install
cp .env.example .env && chmod 600 .env   # optional — tests mock the API
npm run typecheck && npm test && npm run build
```

Requirements: Node.js `>=22.18.0`. No native dependencies.

## Ground rules

- **One core, two surfaces.** Logic lives in `src/core/`; `src/cli.ts` and `src/mcp-server.ts` stay thin. New endpoints should be reachable from both the CLI and MCP unless inherently surface-specific.
- **Spec-first contracts.** Partnerize OpenAPI 1.4.99 is the source of truth, especially where v3 rejects unknown body properties with `400`. When adding/adjusting a request body, verify required fields, `additionalProperties`, enums, and status codes against the spec (or api-docs.partnerize.com) and add a mocked-fetch contract test asserting the exact body shape.
- **Writes stay guardrailed.** Every mutation goes through `executeMutation`: `dryRun` previews without network calls, live writes require `PARTNERIZE_ENABLE_WRITES=true`, destructive operations require `PARTNERIZE_ALLOW_DESTRUCTIVE=true` plus explicit `confirm`. Every attempt (dry or live) is journaled to `mutation_log`. Do not add write paths that bypass this.
- **3-tier MCP split.** Reporting/discovery tools carry `readOnlyHint: true, destructiveHint: false`; additive/update write tools carry `readOnlyHint: false, destructiveHint: false`; destructive deletions/declines belong exclusively in `pz_delete_or_decline` (`destructiveHint: true`).
- **No secrets in the repo.** `.env` and `*.sqlite*` are git-ignored. Tests must run credential-free with a mocked `fetch`.
- **stdout purity.** The MCP server writes protocol frames to stdout; diagnostics go to stderr only.
- Money aggregation uses the BigInt micro-unit helper — keep it that way; never sum commissions with floats.

## Before opening a PR

```bash
npm run typecheck
npm test
npm run build && node dist/cli.js --help
```

## Live smoke test (maintainers with credentials)

```bash
cp .env.example .env && chmod 600 .env   # real keys; keep ENABLE_WRITES=false initially
npm run build
./dist/cli.js participations --status a,t
./dist/cli.js links:create --campaign <id> --url "https://merchant.example/deal" --dry-run
./dist/cli.js status                      # mutation_log shows the dry-run row
```
