import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const ROOT = resolve(import.meta.dirname, "..");
const CLI_PATH = resolve(ROOT, "dist/cli.js");
const MCP_PATH = resolve(ROOT, "dist/mcp.js");

function makeTestEnv(dir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PARTNERIZE_ENV_FILE: join(dir, "nonexistent.env"),
    PARTNERIZE_STATE_DB_PATH: join(dir, "state.sqlite"),
    PARTNERIZE_APPLICATION_KEY: "test-app",
    PARTNERIZE_USER_API_KEY: "test-key",
    PARTNERIZE_DEFAULT_PUBLISHER_ID: "1l1007802",
    PARTNERIZE_DEFAULT_SITE: "greece-main",
    PARTNERIZE_SITES_JSON: JSON.stringify({
      "greece-main": { publisherId: "1l1007802", domain: "greece.example.com", pubrefPrefix: "ss" },
    }),
    PARTNERIZE_ENABLE_WRITES: "false",
    PARTNERIZE_ALLOW_DESTRUCTIVE: "false",
  };
}

test("CLI: --version, --describe, deeplink default site + fragment auto-encode, exit code 2 on validation errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "pz-cli-test-"));
  const env = makeTestEnv(dir);
  try {
    const ver = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH, "--version"], {
      env,
      encoding: "utf8",
    });
    assert.equal(ver.status, 0);
    assert.equal(ver.stdout.trim(), "2.2.0");

    const desc = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH, "--describe"], {
      env,
      encoding: "utf8",
    });
    assert.equal(desc.status, 0);
    const parsedDesc = JSON.parse(desc.stdout);
    assert.ok(parsedDesc.commands.includes("doctor"));
    assert.ok(parsedDesc.commands.includes("conversions:export"));
    assert.ok(parsedDesc.commands.includes("websites:update"));
    assert.ok(parsedDesc.commands.includes("sites:sync"));
    assert.ok(parsedDesc.commands.includes("sites:migrate-file"));
    assert.deepEqual(parsedDesc.aliases, {
      campaigns: "participations",
      commissions: "yield",
      balance: "financials",
    });

    // deeplink honors PARTNERIZE_DEFAULT_SITE and auto-encodes #fragment
    const dl = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        CLI_PATH,
        "deeplink",
        "--camref",
        "1101l9876",
        "--pubref",
        "hero",
        "--url",
        "https://merchant.example/hotels#deals",
      ],
      { env, encoding: "utf8" }
    );
    assert.equal(dl.status, 0, dl.stderr);
    const parsedDl = JSON.parse(dl.stdout);
    assert.equal(parsedDl.pubref, "ss__hero");
    assert.equal(parsedDl.destinationEncoded, true);
    assert.match(parsedDl.trackingUrl, /%23deals$/);

    // Unknown --site returns exit code 2 and structured JSON error with --json
    const badSite = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        CLI_PATH,
        "deeplink",
        "--site",
        "greec-main",
        "--camref",
        "1101l9876",
        "--json",
      ],
      { env, encoding: "utf8" }
    );
    assert.equal(badSite.status, 2);
    const errJson = JSON.parse(badSite.stderr);
    assert.equal(errJson.error.code, "UNKNOWN_SITE_ALIAS");

    // tq:create enforces TqItemSchema and rejects NaN --value with exit code 2
    const badTq = spawnSync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        CLI_PATH,
        "tq:create",
        "--camref",
        "1101l9876",
        "--type",
        "untracked",
        "--order",
        "ORD-1",
        "--value",
        "not-a-number",
        "--json",
      ],
      { env, encoding: "utf8" }
    );
    assert.equal(badTq.status, 2);
    assert.equal(JSON.parse(badTq.stderr).error.code, "INVALID_NUMBER");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: malformed invocations report JSON usage errors before opening the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "pz-args-"));
  const env = {
    PARTNERIZE_ENV_FILE: join(dir, "nonexistent.env"),
    PARTNERIZE_STATE_DB_PATH: join(dir, "state.sqlite"),
  };
  try {
    for (const [args, code, envJson = "false"] of [
      [["--json", "deeplink", "--camref"], "TYPEERROR"],
      [["deeplink", "--bad-flag", "--json"], "TYPEERROR"],
      [["deeplink", "--camref"], "TYPEERROR", "true"],
      [["mistyped", "--json"], "UNKNOWN_COMMAND"],
      [["links:create", "dry-run", "--json"], "UNEXPECTED_ARGUMENT"],
    ] as const) {
      const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH, ...args], {
        cwd: dir,
        env: { ...env, PARTNERIZE_JSON_ERRORS: envJson },
        encoding: "utf8",
      });
      assert.equal(run.status, 2, run.stderr);
      assert.equal(run.stdout, "");
      const { error } = JSON.parse(run.stderr);
      assert.equal(error.code, code);
      assert.equal(error.category, "USAGE");
      assert.equal(error.retryable, false);
      assert.equal(existsSync(env.PARTNERIZE_STATE_DB_PATH), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: status reports effective write flags without requiring API credentials", () => {
  const dir = mkdtempSync(join(tmpdir(), "pz-status-"));
  try {
    const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH, "status"], {
      cwd: dir,
      env: {
        PARTNERIZE_ENV_FILE: join(dir, "nonexistent.env"),
        PARTNERIZE_STATE_DB_PATH: join(dir, "state.sqlite"),
        PARTNERIZE_ENABLE_WRITES: " TRUE ",
        PARTNERIZE_ALLOW_DESTRUCTIVE: "True",
      },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    const status = JSON.parse(run.stdout);
    assert.equal(status.writesEnabled, true);
    assert.equal(status.destructiveAllowed, true);
    assert.deepEqual(status.recentMutations, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP stdio: tools/list exposes 15 tools (10 read-only, 4 additive writes, 1 destructive) and handles SIGTERM cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pz-mcp-test-"));
  const env = makeTestEnv(dir);
  try {
    // 1. Live stdio request/response + clean SIGTERM shutdown
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", MCP_PATH], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lines: string[] = [];
    let buffer = "";
    const waitForToolsList = new Promise<any>((resolvePromise, rejectPromise) => {
      const timeout = setTimeout(() => rejectPromise(new Error("Timed out waiting for tools/list")), 5000);
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          lines.push(line);
          const msg = JSON.parse(line);
          if (msg.id === 2) {
            clearTimeout(timeout);
            resolvePromise(msg);
          }
        }
      });
      child.on("error", (err) => {
        clearTimeout(timeout);
        rejectPromise(err);
      });
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }) + "\n"
    );
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");

    const response = await waitForToolsList;
    const tools: Array<{ name: string; annotations?: Record<string, boolean> }> = response.result.tools;
    assert.equal(tools.length, 15);

    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true);
    const additiveWrites = tools.filter(
      (t) => t.annotations?.readOnlyHint === false && t.annotations?.destructiveHint === false
    );
    const destructive = tools.filter((t) => t.annotations?.destructiveHint === true);

    assert.equal(readOnly.length, 10);
    assert.equal(additiveWrites.length, 4);
    assert.equal(destructive.length, 1);
    assert.equal(destructive[0]?.name, "pz_delete_or_decline");

    // Verify SIGTERM exits cleanly with code 0 (P0 shutdown bug regression test)
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        rejectExit(new Error("MCP server ignored SIGTERM"));
      }, 3000);
      child.once("exit", (code) => {
        clearTimeout(timeout);
        resolveExit(code);
      });
      child.kill("SIGTERM");
    });
    assert.equal(exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP Registry server.json, glama.json, and package.json manifests stay synchronized", () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
  const server = JSON.parse(readFileSync(resolve(ROOT, "server.json"), "utf8"));
  const glama = JSON.parse(readFileSync(resolve(ROOT, "glama.json"), "utf8"));

  assert.equal(pkg.name, "partnerize-kit");
  assert.equal(pkg.mcpName, server.name);
  assert.match(server.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
  assert.equal(server.version, pkg.version);
  assert.ok(server.description.length >= 1 && server.description.length <= 100);
  assert.equal(server.packages?.[0]?.registryType, "npm");
  assert.equal(server.packages?.[0]?.identifier, pkg.name);
  assert.equal(server.packages?.[0]?.version, pkg.version);
  assert.equal(server.packages?.[0]?.transport?.type, "stdio");
  assert.equal(pkg.bin?.["partnerize-kit"], "./dist/mcp.js");
  assert.ok(Array.isArray(glama.maintainers) && glama.maintainers.length > 0);
});
