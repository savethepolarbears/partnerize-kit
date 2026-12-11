# Registering `pz-mcp` with each agent host

All supported hosts speak MCP over stdio: they spawn `node dist/mcp.js` as a subprocess and exchange JSON-RPC on stdin/stdout.

1. **stdout is the protocol channel** — the server never logs to stdout; transport errors go to stderr only. Pass `--disable-warning=ExperimentalWarning` so Node banners stay out of logs.
2. **Secrets stay in `.env`, not host config.** Point `PARTNERIZE_ENV_FILE` at a `0600` `.env`. Host configs below contain no credentials. Keep `PARTNERIZE_ENABLE_WRITES=false` (the `.env.example` default) until you intend live mutations; dry-runs work regardless.
3. **Clean 3-tier tool annotations (15 tools):**
   - **10 read-only tools** carry `readOnlyHint: true, destructiveHint: false, idempotentHint: true` (including `pz_doctor_and_diagnostics` and `validate_website` inside `pz_list_links_websites_and_tags`).
   - **4 additive/update write tools** carry `readOnlyHint: false, destructiveHint: false`.
   - **1 isolated destructive tool** (`pz_delete_or_decline`) carries `readOnlyHint: false, destructiveHint: true` and requires `PARTNERIZE_ALLOW_DESTRUCTIVE=true` plus `confirm: true`.

Replace `/ABSOLUTE/PATH/TO/partnerize-kit` with your clone's absolute path everywhere.

---

## Claude Code

Docs: <https://code.claude.com/docs/en/mcp-quickstart>

```bash
claude mcp add -s user partnerize \
  -e PARTNERIZE_ENV_FILE=/ABSOLUTE/PATH/TO/partnerize-kit/.env \
  -- node --disable-warning=ExperimentalWarning /ABSOLUTE/PATH/TO/partnerize-kit/dist/mcp.js

claude mcp get partnerize   # expect: Connected
```

Project-scoped alternative: copy [`examples/claude/.mcp.json`](../examples/claude/.mcp.json) to your project root.

## OpenAI Codex CLI & Desktop App

Docs: <https://developers.openai.com/codex/mcp/> — servers live in `~/.codex/config.toml` (shared by CLI, desktop app, and IDE extension).

```toml
[mcp_servers.partnerize]
command = "node"
args = ["--disable-warning=ExperimentalWarning", "/ABSOLUTE/PATH/TO/partnerize-kit/dist/mcp.js"]
env_vars = ["PARTNERIZE_ENV_FILE"]
```

```bash
export PARTNERIZE_ENV_FILE=/ABSOLUTE/PATH/TO/partnerize-kit/.env
codex mcp list            # or type /mcp in a Codex session
```

Optional hardening: `default_tools_approval_mode = "prompt"` on the server, or per-tool `tools.pz_delete_or_decline.approval_mode = "prompt"`.

## OpenCode

Docs: <https://opencode.ai/docs/mcp-servers/> — servers live under `mcp.servers` in `opencode.jsonc` (V2 schema).

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "partnerize": {
        "type": "local",
        "command": ["node", "--disable-warning=ExperimentalWarning", "/ABSOLUTE/PATH/TO/partnerize-kit/dist/mcp.js"],
        "environment": {
          "PARTNERIZE_ENV_FILE": "/ABSOLUTE/PATH/TO/partnerize-kit/.env"
        }
      }
    }
  }
}
```

Or: `opencode mcp add partnerize --global --env PARTNERIZE_ENV_FILE=/ABSOLUTE/PATH/TO/partnerize-kit/.env -- node --disable-warning=ExperimentalWarning /ABSOLUTE/PATH/TO/partnerize-kit/dist/mcp.js`, then `opencode mcp list`.

## Google Antigravity (App / CLI / IDE)

Docs: <https://antigravity.google/docs/mcp> — global `~/.gemini/config/mcp_config.json` or workspace `.agents/mcp_config.json`.

```json
{
  "mcpServers": {
    "partnerize": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/ABSOLUTE/PATH/TO/partnerize-kit/dist/mcp.js"],
      "env": {
        "PARTNERIZE_ENV_FILE": "/ABSOLUTE/PATH/TO/partnerize-kit/.env"
      }
    }
  }
}
```

Manage via Customizations → MCP Servers, `agy mcp`, or `/mcp` in the CLI. Allow read-only `mcp(partnerize/*)` tools in your policy if you want unattended reporting while keeping write tools and `pz_delete_or_decline` behind approval.

## Claude Desktop

`~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) / `%APPDATA%\Claude\claude_desktop_config.json` (Windows): same `mcpServers.partnerize` shape as Antigravity above. Restart the app after editing.

---

## Verifying any host without a chat client

```bash
printf '%s\n%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"0.0.1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | PARTNERIZE_ENV_FILE=$PWD/.env node --disable-warning=ExperimentalWarning dist/mcp.js
```

Expect `serverInfo.name: "partnerize-kit"`, `serverInfo.version: "2.1.0"`, and **15 tools** (10× `readOnlyHint: true`, 4× `readOnlyHint: false, destructiveHint: false`, 1× `destructiveHint: true`). Or: `npx @modelcontextprotocol/inspector --cli node --disable-warning=ExperimentalWarning dist/mcp.js --method tools/list`.
