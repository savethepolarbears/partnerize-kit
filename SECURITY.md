# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately to the maintainers (GitHub Security Advisory on the repository once published) rather than opening a public issue. Include reproduction steps and impact.

## Threat model (brief)

- **Credentials live only in `.env`** (git-ignored, recommended mode `0600`). The SQLite state file (`~/.cache/partnerize-kit/state.sqlite`, dir `0700`, db `0600`) persists Basic-Auth-derived request logs inside `mutation_log` request/response JSON — treat it as sensitive: it can contain campaign terms, commission figures, and order references from Transaction Queries. Never commit it or paste rows into public issues.
- **Writes are off by default.** Live mutations require `PARTNERIZE_ENABLE_WRITES=true`; destructive ones additionally require `PARTNERIZE_ALLOW_DESTRUCTIVE=true` and per-call `confirm`. Keep both flags `false` in any `.env` reachable by an automated agent you don't fully trust, and rely on `dryRun` for previews.
- **The MCP server is a local stdio subprocess** bound to no ports; outbound calls go only to `api.partnerize.com` (or your `PARTNERIZE_BASE_URL` override — do not point this at untrusted endpoints with real credentials).
- **Anyone who can invoke `pz`/`pz-mcp`** with your env can act as your Partnerize user (apply to programs, retarget links, file disputes). Restrict filesystem access to the kit directory, `.env`, and state DB accordingly, and use host permission policies (Codex approval modes, OpenCode permissions, Antigravity `mcp(server/tool)` rules) to gate the four mutating tools.
