import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.PARTNERIZE_ENV_FILE = join(tmpdir(), "partnerize-kit-nonexistent.env");
process.env.PARTNERIZE_APPLICATION_KEY = "test-app-key";
process.env.PARTNERIZE_USER_API_KEY = "test-api-key";
process.env.PARTNERIZE_TPS_LIMIT = "20";
process.env.PARTNERIZE_ANALYTICS_TPS_LIMIT = "20";
process.env.PARTNERIZE_ENABLE_WRITES = "false";
process.env.PARTNERIZE_ALLOW_DESTRUCTIVE = "false";

const { PartnerizeSqliteStore } = await import("../src/core/sqlite-store.js");
const { PartnerizeClient } = await import("../src/core/partnerize-client.js");
const { migrateSitesToFile } = await import("../src/core/site-registry.js");
const { loadSiteProfiles } = await import("../src/core/config.js");

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("onboardPartnerWebsites: skips existing & duplicates, pre-validates SSL, injects publisher_id, and syncs 0600 sites file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pz-onboard-test-"));
  const sitesFile = join(dir, "sites.json");
  const prevSitesFile = process.env.PARTNERIZE_SITES_FILE;
  const prevSitesJson = process.env.PARTNERIZE_SITES_JSON;

  try {
    writeFileSync(
      sitesFile,
      JSON.stringify(
        {
          "travel-main": {
            publisherId: "1l1007802",
            websiteId: "w1",
            domain: "travel.example.com",
            pubrefPrefix: "trv",
          },
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
    process.env.PARTNERIZE_SITES_FILE = sitesFile;
    delete process.env.PARTNERIZE_SITES_JSON;
    process.env.PARTNERIZE_ENABLE_WRITES = "true";

    const store = new PartnerizeSqliteStore(":memory:");
    let created = false;
    let postedBody: any = null;

    const fetchFn = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.endsWith("/user/publisher/website/validate")) {
        const body = JSON.parse(String(init.body));
        if (body.website_url.includes("broken.example")) {
          return jsonResponse({ error: { message: "SSL failed" } }, 400);
        }
        return jsonResponse({ valid: true }, 200);
      }
      if (url.endsWith("/user/publisher/1l1007802/website") && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          websites: [
            { website: { website_id: "w1", website_url: "https://www.travel.example.com/", active: "y" } },
            ...(created
              ? [{ website: { website_id: "w2", website_url: "https://italy.example.com", active: "y" } }]
              : []),
          ],
        });
      }
      if (url.endsWith("/user/publisher/1l1007802/website") && init?.method === "POST") {
        postedBody = JSON.parse(String(init.body));
        created = true;
        return jsonResponse({
          websites: [{ website: { website_id: "w2", website_url: "https://italy.example.com", active: "y" } }],
        });
      }
      if (url.endsWith("/reference/vertical")) {
        return jsonResponse({ verticals: [{ vertical: { vertical_id: 10, name: "Travel" } }] });
      }
      if (url.endsWith("/reference/v1/website-types")) {
        return jsonResponse({ website_types: [{ website_type_id: 11, name: "Content" }] });
      }
      return jsonResponse({});
    }) as typeof fetch;

    const client = new PartnerizeClient(store, fetchFn);

    const res = await client.onboardPartnerWebsites({
      publisherId: "1l1007802",
      websites: [
        { websiteUrl: "https://travel.example.com" }, // already exists -> skip
        { websiteUrl: "https://italy.example.com", websiteCountry: "IT", websiteType: 11, websiteVertical: 10, alias: "italy-main", pubrefPrefix: "it" },
        { websiteUrl: "https://www.italy.example.com/" }, // duplicate in batch -> skip
        { websiteUrl: "https://broken.example.com" }, // fails SSL validate
      ],
      validateFirst: true,
      skipExisting: true,
      syncSites: true,
      dryRun: false,
    });

    assert.equal(res.skippedExistingCount, 1);
    assert.equal(res.skippedDuplicateInputCount, 1);
    assert.equal(res.validationFailedCount, 1);
    assert.equal(res.createdCount, 1);
    assert.equal(postedBody.websites.length, 1);
    assert.equal(postedBody.websites[0].publisher_id, "1l1007802");
    assert.equal(postedBody.websites[0].website_country, "IT");
    assert.equal(postedBody.websites[0].website_type, 11);
    assert.equal(postedBody.websites[0].website_vertical, 10);

    // Local sites.json hot-reloaded with new alias + websiteId while preserving travel-main
    assert.equal(res.siteSync?.target, "sites_file");
    assert.equal(res.siteSync?.added.length, 1);
    assert.equal(res.siteSync?.added[0]?.alias, "italy-main");
    assert.equal(res.siteSync?.added[0]?.websiteId, "w2");
    const profiles = loadSiteProfiles();
    assert.equal(profiles.get("travel-main")?.pubrefPrefix, "trv");
    assert.equal(profiles.get("italy-main")?.websiteId, "w2");

    if (process.platform !== "win32") {
      assert.equal(statSync(sitesFile).mode & 0o777, 0o600);
    }

    // Verify new reference endpoints
    const vert = await client.getReferenceData("vertical", true);
    assert.ok(Array.isArray(vert.data.verticals));
    const types = await client.getReferenceData("website_types", true);
    assert.ok(Array.isArray(types.data.website_types));

    store.close();
  } finally {
    process.env.PARTNERIZE_ENABLE_WRITES = "false";
    if (prevSitesFile !== undefined) process.env.PARTNERIZE_SITES_FILE = prevSitesFile;
    else delete process.env.PARTNERIZE_SITES_FILE;
    if (prevSitesJson !== undefined) process.env.PARTNERIZE_SITES_JSON = prevSitesJson;
    else delete process.env.PARTNERIZE_SITES_JSON;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migrateSitesToFile: moves inline PARTNERIZE_SITES_JSON into 0600 file while preserving .env secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "pz-migrate-test-"));
  const envFile = join(dir, ".env");
  const sitesFile = join(dir, "sites.json");
  const prevSitesFile = process.env.PARTNERIZE_SITES_FILE;
  const prevSitesJson = process.env.PARTNERIZE_SITES_JSON;

  try {
    const inline = JSON.stringify({
      "travel-main": { publisherId: "1l1007802", domain: "travel.example.com", pubrefPrefix: "trv" },
    });
    writeFileSync(
      envFile,
      `PARTNERIZE_APPLICATION_KEY=keep-me-secret\nPARTNERIZE_SITES_JSON=${inline}\n`,
      { mode: 0o600 }
    );
    delete process.env.PARTNERIZE_SITES_FILE;
    process.env.PARTNERIZE_SITES_JSON = inline;

    const migrated = migrateSitesToFile({ targetFile: sitesFile, envFile, dryRun: false });
    assert.equal(migrated.siteCount, 1);
    assert.equal(migrated.sitesFilePath, sitesFile);

    const envAfter = readFileSync(envFile, "utf8");
    assert.match(envAfter, /PARTNERIZE_APPLICATION_KEY=keep-me-secret/);
    assert.match(envAfter, new RegExp(`PARTNERIZE_SITES_FILE=${sitesFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(envAfter, /# Migrated to PARTNERIZE_SITES_FILE:/);

    const parsedSites = JSON.parse(readFileSync(sitesFile, "utf8"));
    assert.equal(parsedSites["travel-main"].domain, "travel.example.com");
  } finally {
    if (prevSitesFile !== undefined) process.env.PARTNERIZE_SITES_FILE = prevSitesFile;
    else delete process.env.PARTNERIZE_SITES_FILE;
    if (prevSitesJson !== undefined) process.env.PARTNERIZE_SITES_JSON = prevSitesJson;
    else delete process.env.PARTNERIZE_SITES_JSON;
    rmSync(dir, { recursive: true, force: true });
  }
});
