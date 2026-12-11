# Security Policy

## Reporting a Vulnerability

Please report suspected vulnerabilities privately via [GitHub Security Advisories](https://github.com/savethepolarbears/partnerize-kit/security/advisories/new) rather than opening a public issue. Include reproduction steps and impact.

## Threat Model & Hardening Controls

- **Credentials live only in `.env`** (git-ignored, recommended mode `0600`). Run `pz doctor` to audit local `.env` and SQLite permissions.
- **Hardened SQLite state (`0600` across `.sqlite`, `-wal`, and `-shm`)**: The SQLite state file (`~/.cache/partnerize-kit/state.sqlite`, dir `0700`) stores cached API responses and the `mutation_log` audit ledger (which can contain order references, campaign terms, and commission figures). Permissions are enforced after `PRAGMA journal_mode = WAL` so WAL/SHM sidecars are not exposed at default umask permissions. Never commit SQLite files or paste rows into public issues.
- **Redaction of sensitive banking identifiers**: `GET /user/publisher/{id}/payment_detail` recursively redacts `account_number`, `routing_number`, `iban`, `swift`, `bic`, `sort_code`, `bsb`, `aba`, and tax identifiers inside `payment_detail_values` **before** caching in SQLite or returning to CLI/MCP callers.
- **HTTPS transport enforcement**: `PARTNERIZE_BASE_URL` rejects cleartext `http://` for any non-localhost hostname so HTTP Basic Auth credentials are never transmitted unencrypted.
- **Same-origin SSRF protection on background job outputs**: `getJobV1(id, { includeOutput: true })` validates that `job.hypermedia.response` is a relative path or shares the exact origin of `PARTNERIZE_BASE_URL` before attaching Basic Auth headers.
- **Writes are off by default**: Live mutations require `PARTNERIZE_ENABLE_WRITES=true`. Destructive actions (declining invitations, deleting TQs/websites/tags, disabling tag features) additionally require `PARTNERIZE_ALLOW_DESTRUCTIVE=true` **and** per-call `--confirm` / `confirm: true`, and are isolated in the single MCP tool `pz_delete_or_decline` (`destructiveHint: true`).
- **Local stdio MCP server**: `pz-mcp` binds no network ports and emits JSON-RPC only on `stdout` (diagnostics on `stderr`). Anyone who can invoke `pz`/`pz-mcp` with your `.env` can act as your Partnerize user—restrict filesystem access and gate mutating tools via your MCP host's permission policies.
