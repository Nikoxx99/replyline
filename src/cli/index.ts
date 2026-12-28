#!/usr/bin/env node
// Replyline CLI entry point: manages tenants, knowledge, tools, evals, flows, config, budgets and the server.
// Fast paths (`--help`, `--version`, `secrets generate-key`, `serve`) avoid loading unrelated CLI modules.
import { parseArgs } from "node:util";

export const VERSION = "0.17.1";

const HELP = `Usage: replyline [options] [command]

AI agents and menu chatbots for any messaging channel, with Chatwoot built in.

Options:
  -V, --version           output the version number
  -t, --tenant <slug>     tenant to work on (or REPLYLINE_TENANT)
      --json              machine-readable results and errors for CLI commands
  -h, --help              display help for command

Commands:
  studio <url|path>       build and try a bot locally from a website or documents
  check [file]            test multi-turn conversations against an HTTP bot
  learn                   turn corrections and missed goals into tested answers
  outcomes                define goals, record results and measure completion
  adoption                inspect local usage or share an aggregate report
  init                    set up a sample bot and print a test request
  doctor                  check the database, keys, providers and Chatwoot
  db                      database (migrate)
  secrets                 post-quantum encryption (generate-key, public-key, status, encrypt, rotate)
  tenant                  tenants (create, edit, list, webhook, api-key, panel)
  kb                      knowledge base (add, import, crawl, refresh, list, show, edit, rm, enable, disable, search, export)
  tool                    business API tools (add, import, list, show, test, enable, disable, rm)
  faq                     learned FAQs (pending, approve, reject, learn)
  examples                human-reviewed pairs (collect, import, list, review, export)
  feedback                reply ratings and blind comparisons (import, export)
  eval                    automated evals (add, import, export, list, rm, run, history)
  metrics                 resolution without a human, handoff reasons and unanswered questions
  ask <text...>           asks the agent from the terminal
  flow                    menu flows (schema, validate, import, list, show, enable, disable, entry, rm, test)
  chat                    talks to the tenant end to end
  chatwoot                connects a tenant to a Chatwoot account (connect, status)
  config                  config as code (export, apply, schema)
  budget [slug]           monthly AI spending cap and current usage
  usage                   AI tokens, voice-note minutes and cost per day
  serve                   starts the server: Chatwoot webhooks, HTTP API, web panel and turn worker`;

const rawArgs = process.argv.slice(2);
let globalTenant: string | undefined;
const argv: string[] = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === "-t" || a === "--tenant") { globalTenant = rawArgs[++i]; }
  else if (a.startsWith("--tenant=")) { globalTenant = a.slice(9); }
  else argv.push(a);
}

const cmd = argv[0];

// Keep this before all dynamic imports. Older Node releases cannot even link secrets.ts.
if (Number(process.versions.node.split(".")[0]) < 26) {
  const detail = `Replyline requires Node.js 26 or newer (found ${process.version}).`;
  const fix = "Install Node.js 26 from https://nodejs.org/ or run: nvm install 26 && nvm use 26";
  if (argv.includes("--json") && cmd === "doctor") console.log(JSON.stringify({ checks: [{ name: "Node", ok: false, detail, fix }] }));
  else if (argv.includes("--json")) console.error(JSON.stringify({ error: { message: `${detail} ${fix}` } }));
  else console.error(`${detail} ${fix}`);
  process.exit(1);
}

if (!cmd || cmd === "-h" || cmd === "--help") {
  console.log(HELP);
  process.exit(0);
}
if (cmd === "-V" || cmd === "--version") {
  console.log(VERSION);
  process.exit(0);
}

// Keep standalone tools independent of the server, database and model providers.
if (["check", "studio", "learn", "outcomes", "adoption"].includes(cmd)) {
  const args = argv.slice(1);
  try {
    switch (cmd) {
      case "check": await (await import("./check.js")).runCheck(args); break;
      case "studio": await (await import("./studio.js")).runStudio(args); break;
      case "learn": await (await import("./learn.js")).runLearn(args, globalTenant); break;
      case "outcomes": await (await import("./outcomes.js")).runOutcomes(args, globalTenant); break;
      case "adoption": await (await import("./adoption.js")).runAdoption(args, VERSION, globalTenant); break;
    }
    if ((cmd === "check" || cmd === "studio") && process.env.REPLYLINE_ACTIVITY_FILE &&
        !args.some(a => a === "--help" || a === "-h")) {
      await (await import("./adoption.js")).recordActivity(cmd, process.env.REPLYLINE_ACTIVITY_FILE)
        .catch(() => console.error("Could not update REPLYLINE_ACTIVITY_FILE."));
    }
  } catch (error) {
    const message = cmd === "studio" || cmd === "check"
      ? (error instanceof Error && error.message) || String(error)
      : (await import("./database.js")).cliError(error);
    console.error(args.includes("--json") ? JSON.stringify({ error: { message } }) : `Error: ${message}`);
    process.exitCode = cmd === "check" ? 2 : 1;
  }
} else if (cmd === "secrets" && argv[1] === "generate-key" && !argv.includes("-h") && !argv.includes("--help")) {
  const { formatPublicKey, generateKey, parsePrivateKey } = await import("../core/secrets.js");
  const key = generateKey();
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ REPLYLINE_SECRET_KEY: key, REPLYLINE_PUBLIC_KEY: formatPublicKey(parsePrivateKey(key).public) }));
    process.exit(0);
  }
  console.log(`REPLYLINE_SECRET_KEY=${key}`);
  console.log(`\n# Public key, for machines that only add tenants and tools (encrypt, never decrypt):`);
  console.log(`REPLYLINE_PUBLIC_KEY=${formatPublicKey(parsePrivateKey(key).public)}`);
  console.error("\nStore the private key in your secret manager. Without it the stored secrets cannot be recovered.");
  process.exit(0);
} else if (cmd === "serve") {
  if (argv.includes("-h") || argv.includes("--help")) {
    console.log("Usage: replyline serve [-p, --port <port>]\n\nStarts the server: Chatwoot webhooks, HTTP API channel, web panel and turn worker.");
    process.exit(0);
  }
  const { config } = await import("../core/config.js");
  const { values } = parseArgs({ args: argv.slice(1), options: { port: { type: "string", short: "p" } } });
  const port = values.port !== undefined ? Number(values.port) : config.port;
  // Fail at startup, not on the first webhook: every tenant needs the key to read its secrets.
  const { currentPrivateKey, hasKey } = await import("../core/secrets.js");
  try {
    if (!hasKey()) throw new Error("REPLYLINE_SECRET_KEY is not set. Create one with: replyline secrets generate-key");
    currentPrivateKey();
  } catch (e: any) {
    console.error(`Error: ${e.message ?? e}`);
    process.exit(1);
  }
  const [{ createApp, runQueuedTurn }, jobs, { closeDb }] = await Promise.all([
    import("../channels/webhook.js"), import("../core/jobs.js"), import("../core/db.js"),
  ]);
  const server = createApp().listen(port);
  // Picks up turns left behind by a crash, a deploy or a failure, and retries them.
  const worker = jobs.startTurnWorker(runQueuedTurn);
  console.log(`Replyline listening on http://localhost:${port}`);
  // Deploys send SIGTERM. Nobody should notice (R37): /ready turns 503 so the load balancer stops sending traffic,
  // new connections are refused, turns and HTTP API requests in progress finish and get their answers, turns that
  // were still waiting for their burst stay in the database for another instance, and whatever this process still
  // holds is given back at once instead of when its lease ends. Docker's stop_grace_period must cover the wait.
  const graceMs = Number(process.env.SHUTDOWN_GRACE_SECONDS ?? 50) * 1000;
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`${signal}: finishing turns and requests in progress...`);
    jobs.startStopping();
    const closed = new Promise<void>((ok) => server.close(() => ok()));
    server.closeIdleConnections();
    await Promise.all([worker.stop(graceMs), jobs.drained(graceMs)]);
    // Responses already sent finish leaving; keep-alive connections that stayed idle are closed.
    server.closeIdleConnections();
    await Promise.race([closed, new Promise((ok) => setTimeout(ok, 2_000).unref())]);
    await jobs.releaseMine();
    await closeDb().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
} else {
  const { runCli } = await import("./commands.js");
  await runCli(argv, globalTenant);
}
