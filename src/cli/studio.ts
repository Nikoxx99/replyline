import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const help = `Usage: replyline studio <url|file|directory> [options]

Build a draft from a public page or local documents and try it on this computer.
No database, API keys or messaging account required.

  --openapi <file>   Suggest disabled tools from OpenAPI 3 JSON or YAML
  -p, --port <port>  Listen on 127.0.0.1 (default: a free port)
  --json             Print the configuration and exit
  --headless         Export without starting the simulator
  -o, --out <file>   Write the configuration to a new file and exit
  --tests <file>     Also write a new Replyline Check suite
  -h, --help         Show this help

Example: replyline studio ./docs --openapi api.yaml -o replyline.json --tests replyline.check.json`;

export async function runStudio(args: string[]): Promise<void> {
  const { values: opts, positionals } = parseArgs({
    args, allowPositionals: true, options: {
      help: { type: "boolean", short: "h" }, port: { type: "string", short: "p" },
      openapi: { type: "string" }, json: { type: "boolean" }, headless: { type: "boolean" },
      out: { type: "string", short: "o" }, tests: { type: "string" },
    },
  });
  if (opts.help) { console.log(help); return; }
  if (positionals.length !== 1 || !positionals[0]) throw new Error("Choose one URL, file or directory. See replyline studio --help.");
  if (opts.port !== undefined && (!/^\d+$/.test(opts.port) || Number(opts.port) > 65535)) throw new Error("Use a port from 0 to 65535.");
  if ([opts.out, opts.tests, opts.openapi].includes("")) throw new Error("Specify a file path.");
  const { loadStudio } = await import("../studio/draft.js");
  const studio = await loadStudio(positionals[0], opts.openapi);
  const json = (data: unknown) => JSON.stringify(data, null, 2) + "\n";
  const write = (path: string, data: unknown) => writeFileSync(path, json(data), { flag: "wx", mode: 0o600 });
  if (opts.tests) write(opts.tests, { scenarios: studio.scenarios });
  if (opts.out) write(opts.out, studio.config);
  if (opts.json || (opts.headless && !opts.out)) process.stdout.write(json(studio.config));
  if (opts.json || opts.headless || opts.out) return;
  const { startStudio } = await import("../studio/server.js");
  const { url } = await startStudio(studio, Number(opts.port ?? 0));
  console.log(`Replyline Studio: ${url}\nCheck endpoint: ${url}chat\nKeep this link private. Download your changes before stopping with Ctrl+C.`);
}
