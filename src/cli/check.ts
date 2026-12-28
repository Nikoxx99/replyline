import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { runSuite } from "../check/run.js";

const help = `Usage: replyline check [file] --url <endpoint> [options]

Run multi-turn conversations against an HTTP bot.
Looks for replyline.check.yaml, replyline.check.yml or replyline.check.json.

  --url <endpoint>      Full POST URL, including /v1/tenants/<slug>/messages for Replyline
  --token-env <name>    Read a bearer token from this variable (default: REPLYLINE_CHECK_TOKEN)
  --timeout <ms>        Per-turn timeout in milliseconds (default: 30000)
  --concurrency <n>     Scenarios to run in parallel, 1 to 32 (default: 4)
  --json                Print a JSON report
  -h, --help            Show this help

Example: replyline check booking.yaml --url http://localhost:3000/chat`;

function summary(report: Awaited<ReturnType<typeof runSuite>>) {
  const lines = [];
  for (const scenario of report.scenarios) {
    lines.push(`${scenario.passed ? "PASS" : "FAIL"} ${scenario.name}`);
    for (const [index, turn] of scenario.turns.entries()) {
      if (turn.passed) continue;
      lines.push(`  Turn ${index + 1}: ${turn.user}`);
      if (turn.reply !== undefined) lines.push(`  Bot: ${turn.reply}`);
      for (const reason of turn.failures) lines.push(`  - ${reason}`);
    }
    if (scenario.skipped) lines.push(`  Skipped remaining turns: ${scenario.skipped}`);
  }
  return [...lines, `${report.passed}/${report.total} scenarios passed.`].join("\n");
}

export async function runCheck(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: "boolean", short: "h" }, json: { type: "boolean" },
    url: { type: "string" }, "token-env": { type: "string" }, timeout: { type: "string" }, concurrency: { type: "string" },
  } });
  if (values.help) { console.log(help); return; }
  if (positionals.length > 1) throw new Error("Provide one check file.");
  const url = values.url && URL.parse(values.url);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Provide --url with an HTTP or HTTPS endpoint without embedded credentials.");
  }
  const timeout = Number(values.timeout ?? 30_000);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error("Use --timeout with 1 to 2147483647 milliseconds.");
  const concurrency = Number(values.concurrency ?? 4);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new Error("Use --concurrency with 1 to 32 parallel scenarios.");
  const tokenEnv = values["token-env"] ?? "REPLYLINE_CHECK_TOKEN";
  const token = process.env[tokenEnv]?.trim();
  if (values["token-env"] !== undefined && !token) throw new Error(`Set ${tokenEnv} to the bot's bearer token.`);
  const file = positionals[0] ?? ["replyline.check.yaml", "replyline.check.yml", "replyline.check.json"].find(existsSync);
  if (!file) throw new Error("No check file found. Provide a file or create replyline.check.yaml.");

  const [{ parseSuite }, { runSuite }] = await Promise.all([import("../check/suite.js"), import("../check/run.js")]);
  const suite = await parseSuite(readFileSync(file, "utf8"), file);
  const report = await runSuite(suite, { url, timeout, token, concurrency });
  const output = values.json ? JSON.stringify(report, (_, v) =>
    token && typeof v === "string" ? v.replaceAll(token, "[redacted]") : v, 2) : summary(report);
  console.log(!values.json && token ? output.replaceAll(token, "[redacted]") : output);
  if (report.failed) process.exitCode = 1;
}
