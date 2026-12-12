import { build } from "esbuild";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
function readSource(base, file) {
  const path = join(base, file);
  if (realpathSync(path) !== path) throw new Error("Linked plugin source: " + file);
  return readFileSync(path);
}
const read = path => JSON.parse(readSource(root, path).toString("utf8"));
const pkg = read("package.json");
const plugin = read("plugin.json");
const { name, version, author, description } = plugin;
const server = read("mcp.json").mcpServers[name].args[0].split("/").at(-1);
if (pkg.version !== version || !["mcp.js", "server.js"].includes(server)) {
  throw new Error("Check plugin version and server entry point");
}

// Only ship skill documents explicitly listed in the npm package.
export function copySkills(source, output) {
  for (const file of pkg.files.filter(path => path.startsWith("skills/"))) {
    if (!/^skills\/[a-z0-9-]+\/(SKILL|references\/[a-z0-9-]+)\.md$/.test(file)) {
      throw new Error("Expected an explicit skill document: " + file);
    }
    const data = readSource(source, file);
    const target = join(output, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

// Build outside the source tree during checks so Node cannot resolve missing dependencies there.
export async function pack(parent) {
  mkdirSync(parent, { recursive: true });
  const market = mkdtempSync(join(parent, name + "-"));
  const relative = "./plugins/" + name;
  const output = join(market, relative);
  function write(file, value) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
  }
  function copy(file, destination = file) {
    const to = join(output, destination);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, readSource(root, file));
  }

  // Positive list only. Never copy a checkout, environment file, cache or build tree.
  for (const file of ["plugin.json", "mcp.json", ".mcp.json", "mcp_config.json", "opencode.json",
    "gemini-extension.json", ".codex-plugin/plugin.json", ".claude-plugin/plugin.json",
    ".antigravity-plugin/plugin.json", "LICENSE"]) copy(file);
  copy("PLUGIN.md", "README.md");
  copy("scripts/client-config.mjs", "client-config.mjs");
  copySkills(root, output);
  write(join(output, "package.json"), { name, version, type: "module", engines: pkg.engines, bin: pkg.bin });
  const { metafile } = await build({
    absWorkingDir: root, entryPoints: ["src/cli.ts", "src/" + server.replace(/\.js$/, ".ts")],
    outdir: join(output, "dist"), bundle: true, format: "esm", splitting: true, platform: "node",
    target: "node" + pkg.engines.node.slice(2), metafile: true, minify: true, legalComments: "eof",
    banner: { js: 'import { createRequire as nodeRequire } from "node:module";const require=nodeRequire(import.meta.url);' },
  });
  const deps = new Set(Object.keys(metafile.inputs).map(file =>
    file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean));
  const notices = new Map();
  for (const dir of Array.from(deps).sort()) {
    const label = dir.slice(dir.lastIndexOf("node_modules/"));
    const license = readdirSync(join(root, dir)).find(f => /^licen[sc]e(\.(md|txt))?$/i.test(f));
    if (!license) throw new Error("Check redistribution notice for " + dir);
    const text = readFileSync(join(root, dir, license), "utf8");
    notices.set(text, [...(notices.get(text) ?? []), label]);
  }
  writeFileSync(join(output, "THIRD-PARTY-NOTICES.txt"),
    [...notices].map(([text, dirs]) => dirs.join("\n") + "\n" + text).join("\n\n"));

  // Marketplace metadata lives outside the portable package.
  write(join(market, ".agents/plugins/marketplace.json"), {
    name: name + "-plugins", plugins: [{ name, source: { source: "local", path: relative },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      category: plugin.extensions["com.openai"].interface.category }],
  });
  write(join(market, ".claude-plugin/marketplace.json"), {
    name: name + "-plugins", owner: author, plugins: [{ name, source: relative, description, version }],
  });
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await pack(join(root, "plugin-build")));
}
