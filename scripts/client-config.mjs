// Print a snippet for local stdio clients. No config files or credentials are touched.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = import.meta.dirname;
const { mcpServers } = JSON.parse(readFileSync(join(root, "mcp.json"), "utf8"));
const [name] = Object.keys(mcpServers);
const args = mcpServers[name].args.map(arg => arg.replace("${PLUGIN_ROOT}", () => root));
const command = process.execPath;
const formats = {
  stdio: { mcpServers: { [name]: { command, args } } },
  vscode: { servers: { [name]: { type: "stdio", command, args } } },
  opencode: {
    skills: [join(root, "skills")],
    mcp: { servers: { [name]: { type: "local", command: [command, ...args], cwd: root } } },
  },
};
const format = process.argv[2] ?? "stdio";
if (!Object.hasOwn(formats, format)) {
  console.error("Usage: node client-config.mjs [stdio|vscode|opencode]");
  process.exitCode = 2;
} else {
  console.log(JSON.stringify(formats[format], null, 2));
}
