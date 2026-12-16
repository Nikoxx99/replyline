// Shared by scripts/load-*.mjs and scripts/chaos-*.mjs: the built server (dist/) as real processes, a Postgres
// schema of its own, and a fake outside world that behaves like the real one: Chatwoot (5 s webhook timeout, retries
// only on 429 and 500, opens the conversation when the bot does not take a message) and an OpenAI-compatible model
// with a configurable latency. Every customer message carries a token and the model echoes the tokens it was asked
// about, so each message can be followed to its answers: none = lost, more than one = duplicated.
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { Agent, createServer, request } from "node:http";
import { resolve } from "node:path";
import { promisify } from "node:util";
import pg from "pg";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const cli = resolve(root, "dist", "cli", "index.js");
export const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

/** --name value arguments over defaults; numbers stay numbers. */
export function options(defaults) {
  const out = { ...defaults };
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].replace(/^--/, "").replace(/-(\w)/g, (_, c) => c.toUpperCase());
    if (!(key in defaults)) throw new Error(`Unknown option ${args[i]}. Options: ${Object.keys(defaults).join(", ")}`);
    out[key] = typeof defaults[key] === "number" ? Number(args[i + 1]) : args[i + 1];
  }
  return out;
}

export const quantile = (values, q) => {
  if (!values.length) return null;
  const s = values.toSorted((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
export const summary = (values) => ({
  n: values.length, p50: Math.round(quantile(values, 0.5) ?? 0), p95: Math.round(quantile(values, 0.95) ?? 0),
  p99: Math.round(quantile(values, 0.99) ?? 0), max: Math.round(quantile(values, 1) ?? 0),
});

/** Log-normal latency around a median: most calls are close to it, a few take several times longer. */
const latency = (median, sigma = 0.5) => {
  const normal = Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
  return median * Math.exp(sigma * normal);
};

export async function startLab(o) {
  const baseUrl = process.env.DATABASE_URL ?? "postgres://replyline:replyline@localhost:5432/replyline_test";
  const schema = `rl_load_${process.pid}_${Date.now().toString(36)}`;
  const dbUrl = new URL(baseUrl);
  dbUrl.searchParams.set("options", `-c search_path=${schema},public`);
  const sql = async (text, params) => {
    const c = new pg.Client({ connectionString: dbUrl.toString() });
    c.on("error", () => {});
    await c.connect();
    try {
      return (await c.query(text, params)).rows;
    } finally {
      await c.end().catch(() => {});
    }
  };
  for (const ext of ["vector", "pgcrypto", "btree_gin"]) await sql(`CREATE EXTENSION IF NOT EXISTS ${ext} SCHEMA public`).catch(() => {});
  await sql(`CREATE SCHEMA ${schema}`);

  // ---------- the outside world ----------
  const faults = { chatwoot: null, model: null };
  /** conversation → { status, tokens: Map(token → { sentAt, answers: [], handedAt }) } */
  const convs = new Map();
  const tenants = [];
  const stats = { webhooks: [], webhookErrors: {}, openedByChatwoot: 0, handoffs: 0, modelCalls: 0, botMessages: 0, firstErrors: [] };
  const servers = [];
  let nextMessageId = 1;
  let nextServer = 0;
  const agent = new Agent({ keepAlive: true, maxSockets: 500 });

  const send = (s, url, body, timeoutMs = 5000) => new Promise((ok) => {
    const started = performance.now();
    const req = request(`${s.base}${url}`, {
      method: "POST", agent, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, timeout: timeoutMs,
    }, (res) => {
      res.resume();
      res.once("end", () => ok({ status: res.statusCode, ms: performance.now() - started }));
      res.once("error", () => ok({ status: 0, ms: performance.now() - started }));
    });
    req.once("timeout", () => req.destroy(new Error("timeout")));
    req.once("error", (e) => ok({ status: 0, error: e.message, ms: performance.now() - started }));
    req.end(body);
  });

  /** One webhook with Chatwoot's rules (lib/webhooks/trigger.rb): 3 tries, 3 s apart, and only after a 429 or a 500. */
  async function webhook(conv, payload) {
    const body = JSON.stringify(payload);
    for (let attempt = 1; ; attempt++) {
      // A load balancer that only knows about the servers that are up.
      const up = servers.filter((s) => s.up);
      const s = up[nextServer++ % Math.max(1, up.length)];
      const r = s ? await send(s, conv.tenant.path, body) : { status: 0, ms: 0, error: "no server" };
      if (r.status === 200) {
        stats.webhooks.push(r.ms);
        return true;
      }
      const why = r.status || r.error;
      stats.webhookErrors[why] = (stats.webhookErrors[why] ?? 0) + 1;
      if ((r.status === 429 || r.status === 500) && attempt < 3) {
        await sleep(3000);
        continue;
      }
      if (payload.event === "message_created" && conv.status === "pending") {
        stats.openedByChatwoot++;
        setStatus(conv, "open");
      }
      return false;
    }
  }

  const conversationOf = (conv) => ({
    id: conv.id, status: conv.status, channel: "Channel::Whatsapp", inbox_id: 1, labels: [], custom_attributes: {},
    meta: { sender: { id: conv.id, name: `Customer ${conv.id}`, phone_number: `+57300${conv.id}` } },
  });

  function setStatus(conv, status) {
    if (conv.status === status) return;
    conv.status = status;
    if (status === "open") {
      // A person has it now: what was unanswered is in good hands. They give it back to the bot a little later.
      for (const t of conv.tokens.values()) if (!t.answers.length) t.handedAt ??= performance.now();
      setTimeout(() => setStatus(conv, "pending"), 3000).unref();
    }
    void webhook(conv, { event: "conversation_status_changed", id: conv.id, status, conversation: conversationOf(conv) });
  }

  const world = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const body = raw ? JSON.parse(raw) : {};
      const json = (status, data, headers = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(data));
      };
      if (req.url.startsWith("/openai/")) {
        if (req.url.endsWith("/embeddings")) {
          await sleep(latency(o.embedMs, 0.3));
          const input = [].concat(body.input);
          const vector = Array.from({ length: 256 }, () => Math.random());
          return json(200, { object: "list", model: "e", usage: { prompt_tokens: 1, total_tokens: 1 }, data: input.map((_, index) => ({ object: "embedding", index, embedding: vector })) });
        }
        stats.modelCalls++;
        if (faults.model) return json(faults.model, { error: { message: "fault", type: "x", code: "x", param: null } });
        await sleep(latency(o.llmMs));
        const last = [].concat(body.input).filter((m) => m.role === "user").at(-1);
        const text = typeof last.content === "string" ? last.content : last.content.map((p) => p.text).join("");
        return json(200, {
          id: `r${stats.modelCalls}`, object: "response", created_at: 1, status: "completed", model: "m",
          output: [{ type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: `Answer to ${(text.match(/#\d+#/g) ?? []).join(" ")}`, annotations: [] }] }],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
        });
      }
      const id = Number(req.url.match(/\/conversations\/(\d+)\//)?.[1]);
      const conv = convs.get(id);
      await sleep(latency(o.chatwootMs, 0.3));
      if (faults.chatwoot) return json(faults.chatwoot, { error: "fault" });
      if (conv && req.url.endsWith("/toggle_status")) {
        stats.handoffs++;
        setStatus(conv, body.status);
      }
      if (conv && req.url.endsWith("/messages") && body.private === false) {
        stats.botMessages++;
        const now = performance.now();
        for (const token of body.content.match(/#\d+#/g) ?? []) conv.tokens.get(token)?.answers.push(now);
        // Chatwoot reports the bot's own messages back to the bot.
        void webhook(conv, {
          event: "message_created", id: 1e9 + nextMessageId++, message_type: "outgoing", content: body.content, sender: { id: 1, type: "agent_bot" }, conversation: conversationOf(conv),
        });
      }
      return json(200, { id: nextMessageId++, payload: [] });
    });
  });
  await new Promise((ok) => world.listen(0, "127.0.0.1", ok));
  const worldUrl = `http://127.0.0.1:${world.address().port}`;

  // ---------- the server ----------
  const { stdout } = await run(process.execPath, [cli, "secrets", "generate-key"]);
  const env = {
    ...process.env, DATABASE_URL: dbUrl.toString(), PGAPPNAME: schema, REPLYLINE_SECRET_KEY: stdout.match(/rlsk1_[A-Za-z0-9_-]+/)[0],
    LLM_PROVIDER: "openai", EMBEDDING_PROVIDER: "openai", OPENAI_API_KEY: "x", OPENAI_BASE_URL: `${worldUrl}/openai`, EMBEDDING_DIM: "256",
    BURST_SECONDS: String(o.burst), LEARN_ON_RESOLVE: "false",
  };
  const command = async (...args) => (await run(process.execPath, [cli, ...args], { env, cwd: root })).stdout;
  await command("db", "migrate");
  for (let i = 0; i < o.tenants; i++) {
    const slug = `shop-${i}`;
    await command("tenant", "create", slug, "-n", `Shop ${i}`, "--chatwoot-url", worldUrl, "--account", "1", "--bot-token", "tok");
    await command("-t", slug, "kb", "add", "--text", "We ship to Canada and Mexico in 8 business days.", "--title", "Shipping");
    const link = new URL((await command("tenant", "webhook", slug, "--base-url", "http://x")).trim());
    // The loop guard would hand off the busiest conversations of an accelerated run.
    await sql("UPDATE tenants SET settings = settings || '{\"max_bot_turns\": 100000}' WHERE slug = $1", [slug]);
    tenants.push({ slug, path: `${link.pathname}${link.search}` });
  }
  for (let i = 1; i <= o.conversations; i++) convs.set(i, { id: i, tenant: tenants[i % tenants.length], status: "pending", tokens: new Map() });

  async function startServer(index) {
    const port = o.port + index;
    const child = spawn(process.execPath, [cli, "serve", "-p", String(port)], { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const s = { index, base: `http://127.0.0.1:${port}`, child, up: false, exit: new Promise((ok) => child.once("exit", (code, signal) => ok(signal ?? code))) };
    servers[index] = s;
    child.stderr.on("data", (d) => {
      for (const line of String(d).split("\n")) {
        const m = line.match(/failed \(attempt \d+\): (.*)|\[db\] (.*)|poll failed: (.*)|^(\w*Error: .*)/);
        if (m && stats.firstErrors.length < 5000) stats.firstErrors.push((m[1] ?? m[2] ?? m[3] ?? m[4]).slice(0, 120));
      }
    });
    child.stdout.resume();
    for (let i = 0; i < 200 && !s.up; i++) {
      s.up = await fetch(`${s.base}/ready`).then((r) => r.ok, () => false);
      if (!s.up) await sleep(50);
    }
    if (!s.up) throw new Error(`server ${index} did not start`);
    return s;
  }
  for (let i = 0; i < o.replicas; i++) await startServer(i);

  // ---------- what is measured while it runs ----------
  const samples = [];
  const health = [];
  const startedAt = performance.now();
  const rssOf = (pid) => {
    try {
      return Math.round(Number(readFileSync(`/proc/${pid}/status`, "utf8").match(/VmRSS:\s+(\d+)/)[1]) / 1024);
    } catch {
      return null; // Only Linux has /proc.
    }
  };
  const sampler = setInterval(async () => {
    const [db] = await sql(`SELECT (SELECT count(*)::int FROM pg_stat_activity WHERE application_name = $1) AS connections,
      (SELECT count(*)::int FROM turn_jobs) AS turns`, [schema]).catch(() => [{}]);
    samples.push({ s: Math.round((performance.now() - startedAt) / 1000), rss: servers.map((x) => rssOf(x.child.pid)), ...db });
  }, o.sampleSeconds * 1000);
  const prober = setInterval(() => {
    for (const s of servers.filter((x) => x.up)) {
      const t = performance.now();
      fetch(`${s.base}/health`).then((r) => r.arrayBuffer()).then(() => health.push(performance.now() - t), () => {});
    }
  }, 500);

  let nextToken = 1;
  return {
    sql, stats, faults, servers, convs, samples, startServer, env,
    /** One customer message. */
    say(conv) {
      const token = `#${nextToken++}#`;
      conv.tokens.set(token, { sentAt: performance.now(), answers: [], handedAt: conv.status === "open" ? performance.now() : undefined });
      return webhook(conv, {
        event: "message_created", id: nextMessageId++, message_type: "incoming", content: `do you ship to Canada? ${token}`,
        sender: { id: conv.id, name: `Customer ${conv.id}`, phone_number: `+57300${conv.id}`, type: "contact" }, conversation: conversationOf(conv),
      });
    },
    /** Waits until every message has an answer or a person, or nothing happens for `quietSeconds`. */
    async settle(quietSeconds) {
      const open = () => [...convs.values()].reduce((n, c) => n + [...c.tokens.values()].filter((t) => !t.answers.length && !t.handedAt).length, 0);
      let last = open();
      let since = Date.now();
      while (open() > 0 && Date.now() - since < quietSeconds * 1000) {
        await sleep(500);
        if (open() !== last) {
          last = open();
          since = Date.now();
        }
      }
      // Late duplicates count too.
      await sleep(5000);
    },
    report() {
      const tokens = [...convs.values()].flatMap((c) => [...c.tokens.entries()].map(([token, t]) => ({ conv: c.id, token, ...t })));
      const answered = tokens.filter((t) => t.answers.length);
      const errors = {};
      for (const e of stats.firstErrors) {
        const key = e.replace(/\d+/g, "N");
        errors[key] = (errors[key] ?? 0) + 1;
      }
      const rss = samples.map((x) => x.rss[0]).filter(Boolean);
      return {
        messages: tokens.length,
        answered: answered.length,
        handedToAPerson: tokens.filter((t) => !t.answers.length && t.handedAt).length,
        lost: tokens.filter((t) => !t.answers.length && !t.handedAt).length,
        answeredTwiceOrMore: tokens.filter((t) => t.answers.length > 1).length,
        worstRepeat: Math.max(0, ...tokens.map((t) => t.answers.length)),
        botMessages: stats.botMessages, modelCalls: stats.modelCalls, handoffsByTheBot: stats.handoffs, openedByChatwoot: stats.openedByChatwoot,
        waitMs: summary(answered.map((t) => t.answers[0] - t.sentAt)),
        webhookMs: summary(stats.webhooks), webhookErrors: stats.webhookErrors, healthMs: summary(health),
        rssMb: rss.length ? { first: rss[0], max: Math.max(...rss), last: rss.at(-1) } : "only on Linux",
        maxDbConnections: Math.max(0, ...samples.map((x) => x.connections ?? 0)), maxPendingTurns: Math.max(0, ...samples.map((x) => x.turns ?? 0)),
        serverErrors: Object.fromEntries(Object.entries(errors).sort((a, b) => b[1] - a[1]).slice(0, 8)),
      };
    },
    async close() {
      clearInterval(sampler);
      clearInterval(prober);
      for (const s of servers) s.child.kill("SIGKILL");
      await Promise.all(servers.map((s) => s.exit));
      await sql(`DROP SCHEMA ${schema} CASCADE`);
      world.closeAllConnections();
      world.close();
      agent.destroy();
    },
  };
}
