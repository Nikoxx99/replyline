#!/usr/bin/env node
// Chaos test of the built server: the same customers as load-chatwoot.mjs while things break every few seconds.
// At the end it counts the messages nobody answered, the ones answered more than once and how long customers waited.
//
//   pnpm build && DATABASE_URL=postgres://... node scripts/chaos-kill.mjs --mode kill
//
// Modes:
//   kill       kill -9 a random replica and start it again
//   deploy     SIGTERM a replica, wait for it to end and start it again (a rolling deploy; needs real signals: Linux, macOS)
//   database   run PG_RESTART_COMMAND (a real restart), or drop every connection when it is not set
//   chatwoot   Chatwoot answers 503 for `faultSeconds`
//   model      the model provider answers 429 for `faultSeconds`
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { options, sleep, startLab } from "./load-lib.mjs";

const o = options({
  mode: "kill", seconds: 180, every: 15, faultSeconds: 60,
  rate: 4, conversations: 300, tenants: 3, replicas: 2, burst: 2, llmMs: 2000, embedMs: 100, chatwootMs: 100,
  sampleSeconds: 5, quiet: 240, port: 4200, out: "",
});

const lab = await startLab(o);
const log = (...m) => console.error(`[${new Date().toISOString().slice(11, 19)}]`, ...m);
let faults = 0;

const actions = {
  async kill() {
    const s = lab.servers[faults % lab.servers.length];
    s.child.kill("SIGKILL");
    await s.exit;
    s.up = false;
    await lab.startServer(s.index);
  },
  async deploy() {
    const s = lab.servers[faults % lab.servers.length];
    // The load balancer stops sending first, which is the kindest deploy there is.
    s.up = false;
    s.child.kill("SIGTERM");
    log("exit:", await s.exit);
    await lab.startServer(s.index);
  },
  async database() {
    if (process.env.PG_RESTART_COMMAND) await promisify(execFile)("sh", ["-c", process.env.PG_RESTART_COMMAND]);
    else await lab.sql("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1", [lab.env.PGAPPNAME]);
  },
  async chatwoot() {
    lab.faults.chatwoot = 503;
    await sleep(o.faultSeconds * 1000);
    lab.faults.chatwoot = null;
  },
  async model() {
    lab.faults.model = 429;
    await sleep(o.faultSeconds * 1000);
    lab.faults.model = null;
  },
};
if (!actions[o.mode]) throw new Error(`Unknown mode ${o.mode}: ${Object.keys(actions).join(", ")}`);

try {
  const conversations = [...lab.convs.values()];
  const end = performance.now() + o.seconds * 1000;
  const pending = [];
  const chaos = (async () => {
    while (performance.now() + o.every * 1000 < end) {
      await sleep(o.every * 1000);
      log(o.mode, ++faults);
      await actions[o.mode]().catch((e) => log("fault failed:", e.message));
    }
  })();
  while (performance.now() < end) {
    pending.push(lab.say(conversations[Math.floor(Math.random() * conversations.length)]));
    await sleep((1000 * -Math.log(1 - Math.random())) / o.rate);
  }
  await Promise.all([...pending, chaos]);
  await lab.settle(o.quiet);
  const left = await lab.sql("SELECT count(*)::int AS turns, (SELECT count(*)::int FROM messages WHERE role='customer' AND NOT handled) AS unhandled FROM turn_jobs");
  const result = { options: o, faults, ...lab.report(), leftInDatabase: left[0] };
  console.log(JSON.stringify(result, null, 2));
  if (o.out) writeFileSync(o.out, JSON.stringify({ ...result, samples: lab.samples }, null, 2));
} finally {
  await lab.close();
}
