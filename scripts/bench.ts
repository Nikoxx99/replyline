#!/usr/bin/env tsx
/**
 * Reproducible performance & footprint benchmark for Replyline.
 *
 * Measures:
 *  - Build output size (dist/)
 *  - Production install footprint (prod node_modules size + package count)
 *  - Docker image size, ML-KEM verification, container cold start & RSS (if Docker is available)
 *  - Local process cold start to first /health 200 OK & idle RSS (median of 5 runs)
 *  - CLI --help & secrets generate-key latency
 *  - Webhook hot-path latency & DB round trips per message (fake LLM, BURST_SECONDS=0)
 *  - Hybrid search() cold & warm latency across a multi-tenant KB (~800 chunks)
 *  - Document reindex (updateDocument with 1/12 paragraphs changed) latency & DB queries
 *
 * Usage:
 *   pnpm exec tsx scripts/bench.ts [--skip-docker] [--skip-db] [--no-build] [--json]
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const ROOT = resolve(import.meta.dirname, "..");
const args = new Set(process.argv.slice(2));
const skipDocker = args.has("--skip-docker");
const skipDb = args.has("--skip-db");
const noBuild = args.has("--no-build");
const jsonOut = args.has("--json");

// Ensure test/fake env BEFORE dynamically importing src modules.
process.env.DATABASE_URL ??= "postgres://replyline:replyline@localhost:5432/replyline_test";
process.env.LLM_PROVIDER = "fake";
process.env.EMBEDDING_PROVIDER = "fake";
process.env.TRANSCRIPTION_PROVIDER = "fake";
process.env.EMBEDDING_DIM ??= "256";
process.env.BURST_SECONDS = "0";

const log = (...m: unknown[]) => {
  if (!jsonOut) console.error(...m);
};

function dirStats(dir: string): { bytes: number; files: number } {
  if (!existsSync(dir)) return { bytes: 0, files: 0 };
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        bytes += statSync(full).size;
        files++;
      }
    }
  }
  return { bytes, files };
}

function measureSrcLoc(dir: string) {
  let files = 0;
  let totalLines = 0;
  let codeLines = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith(".ts")) {
        const text = readFileSync(full, "utf8");
        const lines = text.split(/\r?\n/);
        files++;
        totalLines += lines.length;
        codeLines += lines.filter((l) => {
          const t = l.trim();
          return t.length > 0 && !t.startsWith("//") && !t.startsWith("/*") && !t.startsWith("*");
        }).length;
        bytes += Buffer.byteLength(text, "utf8");
      }
    }
  }
  return { files, totalLines, codeLines, bytes, kb: kb(bytes) };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

const median = (v: number[]) => percentile(v, 50);
const mean = (v: number[]) => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0);
const round = (n: number, d = 2) => Number(n.toFixed(d));
const mb = (bytes: number) => round(bytes / (1024 * 1024), 2);
const kb = (bytes: number) => round(bytes / 1024, 1);

function getProcessRssBytes(pid: number): number | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell",
        ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
      const n = Number(out);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
    return m ? Number(m[1]) * 1024 : null;
  } catch {
    return null;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => ok(port));
    });
  });
}

async function waitForHealth(port: number, timeoutMs = 15_000): Promise<number> {
  const start = performance.now();
  const url = `http://127.0.0.1:${port}/health`;
  while (performance.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return performance.now() - start;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function detectDocker(): { mode: "native" | "wsl" | "none"; run: (dockerArgs: string[], opts?: { cwd?: string }) => { status: number; stdout: string; stderr: string } } {
  const native = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
  if (native.status === 0 && native.stdout.trim()) {
    return {
      mode: "native",
      run: (dockerArgs, opts) => {
        const r = spawnSync("docker", dockerArgs, { cwd: opts?.cwd ?? ROOT, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
        return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
      },
    };
  }
  if (process.platform === "win32") {
    const wsl = spawnSync("wsl", ["-d", "Ubuntu", "-e", "docker", "info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
    if (wsl.status === 0 && wsl.stdout.trim()) {
      const wslRoot = execFileSync("wsl", ["-d", "Ubuntu", "-e", "wslpath", "-a", ROOT], { encoding: "utf8" }).trim();
      return {
        mode: "wsl",
        run: (dockerArgs) => {
          const r = spawnSync("wsl", ["-d", "Ubuntu", "--cd", wslRoot, "-e", "docker", ...dockerArgs], { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 });
          return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
        },
      };
    }
  }
  return {
    mode: "none",
    run: () => ({ status: 1, stdout: "", stderr: "docker unavailable" }),
  };
}

function runPnpm(pnpmArgs: string[], opts: { stdio?: "inherit" | "pipe" } = {}) {
  if (process.platform === "win32") {
    return spawnSync("cmd.exe", ["/c", "pnpm", ...pnpmArgs], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: opts.stdio ?? "pipe",
    });
  }
  return spawnSync("pnpm", pnpmArgs, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: opts.stdio ?? "pipe",
  });
}

function measureProdFootprint() {
  log("Measuring production install footprint (pnpm deploy --prod)...");
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const directProdDeps = Object.keys(pkg.dependencies ?? {}).length;
  const dist = dirStats(join(ROOT, "dist"));

  const tmp = mkdtempSync(join(tmpdir(), "replyline-bench-prod-"));
  try {
    const r = runPnpm(["deploy", "--prod", "--legacy", tmp]);
    if (r.status !== 0) {
      return {
        directProdDeps,
        prodPackageCount: null,
        prodNodeModulesBytes: null,
        prodNodeModulesMb: null,
        distBytes: dist.bytes,
        distKb: kb(dist.bytes),
        distFiles: dist.files,
        totalRuntimeBytes: null,
        totalRuntimeMb: null,
        error: r.stderr.trim() || "pnpm deploy failed",
      };
    }

    const nmDir = join(tmp, "node_modules");
    const pnpmStore = join(nmDir, ".pnpm");
    let prodPackageCount = 0;
    let prodNodeModulesBytes = 0;
    if (existsSync(pnpmStore)) {
      const dirs = readdirSync(pnpmStore, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "node_modules");
      prodPackageCount = dirs.length;
      for (const d of dirs) {
        prodNodeModulesBytes += dirStats(join(pnpmStore, d.name)).bytes;
      }
    } else if (existsSync(nmDir)) {
      prodNodeModulesBytes = dirStats(nmDir).bytes;
    }

    const totalRuntimeBytes = dist.bytes + prodNodeModulesBytes;
    return {
      directProdDeps,
      prodPackageCount,
      prodNodeModulesBytes,
      prodNodeModulesMb: mb(prodNodeModulesBytes),
      distBytes: dist.bytes,
      distKb: kb(dist.bytes),
      distFiles: dist.files,
      totalRuntimeBytes,
      totalRuntimeMb: mb(totalRuntimeBytes),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function measureCliAndServer(secretKey: string) {
  const cliPath = join(ROOT, "dist", "cli", "index.js");
  if (!existsSync(cliPath)) throw new Error(`Missing built CLI at ${cliPath}`);

  log("Measuring CLI --help and secrets generate-key latency...");
  const helpTimes: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    execFileSync(process.execPath, [cliPath, "--help"], { cwd: ROOT, stdio: "ignore" });
    helpTimes.push(performance.now() - t0);
  }

  const keygenTimes: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    execFileSync(process.execPath, [cliPath, "secrets", "generate-key"], { cwd: ROOT, stdio: "ignore" });
    keygenTimes.push(performance.now() - t0);
  }

  log("Measuring local server cold start and idle RSS (5 runs)...");
  const coldStartRuns: number[] = [];
  const rssRuns: number[] = [];
  for (let i = 0; i < 5; i++) {
    const port = await getFreePort();
    const t0 = performance.now();
    const child = spawn(process.execPath, [cliPath, "serve", "--port", String(port)], {
      cwd: ROOT,
      env: {
        ...process.env,
        REPLYLINE_SECRET_KEY: secretKey,
        LLM_PROVIDER: "fake",
        EMBEDDING_PROVIDER: "fake",
        BURST_SECONDS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (c) => (stderr += c.toString()));
    try {
      await waitForHealth(port, 15_000);
      coldStartRuns.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 250));
      const rss = child.pid ? getProcessRssBytes(child.pid) : null;
      if (rss !== null) rssRuns.push(rss);
    } catch (e) {
      throw new Error(`Server failed to start: ${(e as Error).message}\n${stderr}`);
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          r(undefined);
        }, 2000);
        child.once("exit", () => {
          clearTimeout(timer);
          r(undefined);
        });
      });
    }
  }

  return {
    cliHelpMedianMs: round(median(helpTimes), 1),
    cliKeygenMedianMs: round(median(keygenTimes), 1),
    coldStartMedianMs: round(median(coldStartRuns), 1),
    coldStartP95Ms: round(percentile(coldStartRuns, 95), 1),
    coldStartMinMs: round(Math.min(...coldStartRuns), 1),
    idleRssMedianMb: rssRuns.length ? mb(median(rssRuns)) : null,
    idleRssMinMb: rssRuns.length ? mb(Math.min(...rssRuns)) : null,
    idleRssMaxMb: rssRuns.length ? mb(Math.max(...rssRuns)) : null,
  };
}

async function measureDocker(secretKey: string) {
  if (skipDocker) return { skipped: true, reason: "--skip-docker" };
  const docker = detectDocker();
  if (docker.mode === "none") return { skipped: true, reason: "Docker daemon not available" };

  const tag = "replyline-bench:measure";
  log(`Building Docker image (${docker.mode})...`);
  const buildStart = performance.now();
  const buildRes = docker.run(["build", "-t", tag, "."]);
  const buildMs = performance.now() - buildStart;
  if (buildRes.status !== 0) {
    return { skipped: false, error: `docker build failed: ${buildRes.stderr.slice(-500)}` };
  }

  const insp = docker.run(["image", "inspect", tag, "--format", "{{.Size}}"]);
  const imageSizeBytes = Number(insp.stdout.trim());
  const diskRes = docker.run(["images", tag, "--format", "{{.Size}}"]);
  const imageDiskUsage = diskRes.stdout.trim() || null;

  log("Verifying ML-KEM secrets generate-key inside Docker image...");
  const mlkem = docker.run(["run", "--rm", tag, "node", "dist/cli/index.js", "secrets", "generate-key"]);
  const mlkemOk = mlkem.status === 0 && mlkem.stdout.includes("REPLYLINE_SECRET_KEY=rlsk1_");

  log("Measuring container cold start & idle RSS...");
  const port = await getFreePort();
  const cname = `replyline-bench-${Date.now()}`;
  const t0 = performance.now();
  const started = docker.run([
    "run", "-d", "--rm", "--name", cname,
    "-p", `127.0.0.1:${port}:3000`,
    "-e", `REPLYLINE_SECRET_KEY=${secretKey}`,
    "-e", "LLM_PROVIDER=fake",
    "-e", "EMBEDDING_PROVIDER=fake",
    "-e", "DATABASE_URL=postgres://replyline:replyline@localhost:5432/replyline_test",
    tag,
  ]);

  let containerColdStartMs: number | null = null;
  let containerIdleRssMb: number | null = null;
  if (started.status === 0) {
    try {
      await waitForHealth(port, 20_000);
      containerColdStartMs = round(performance.now() - t0, 1);
      await new Promise((r) => setTimeout(r, 300));
      // Try reading exact VmRSS from /proc/1/status inside container, fall back to docker stats.
      const procRss = docker.run(["exec", cname, "cat", "/proc/1/status"]);
      const m = procRss.status === 0 ? procRss.stdout.match(/^VmRSS:\s+(\d+)\s+kB/m) : null;
      if (m) {
        containerIdleRssMb = mb(Number(m[1]) * 1024);
      } else {
        const stats = docker.run(["stats", "--no-stream", "--format", "{{.MemUsage}}", cname]);
        const sm = stats.stdout.match(/([\d.]+)\s*(KiB|MiB|GiB|kB|MB|GB)/);
        if (sm) {
          const val = Number(sm[1]);
          const unit = sm[2];
          const mult = unit.startsWith("G") ? 1024 : unit.startsWith("M") ? 1 : 1 / 1024;
          containerIdleRssMb = round(val * mult, 2);
        }
      }
    } finally {
      docker.run(["rm", "-f", cname]);
    }
  }

  return {
    skipped: false,
    mode: docker.mode,
    imageSizeBytes,
    imageSizeMb: mb(imageSizeBytes),
    imageDiskUsage,
    buildSeconds: round(buildMs / 1000, 1),
    mlkemVerified: mlkemOk,
    containerColdStartMs,
    containerIdleRssMb,
  };
}

async function measureHotPath(secretKey: string) {
  if (skipDb) return { skipped: true, reason: "--skip-db" };

  process.env.REPLYLINE_SECRET_KEY = secretKey;

  // Instrument pg.Client.prototype.query BEFORE importing src/core/db.ts so we count every SQL round trip.
  const pgMod = (await import("pg")).default;
  const origQuery = pgMod.Client.prototype.query;
  let queryCount = 0;
  let queryTimeMs = 0;
  let tracking = false;

  pgMod.Client.prototype.query = function patchedQuery(this: any, ...qArgs: any[]) {
    if (!tracking) return origQuery.apply(this, qArgs as any);
    queryCount++;
    const t0 = performance.now();
    const res = origQuery.apply(this, qArgs as any);
    if (res && typeof (res as Promise<unknown>).finally === "function") {
      return (res as Promise<unknown>).finally(() => {
        queryTimeMs += performance.now() - t0;
      });
    }
    queryTimeMs += performance.now() - t0;
    return res;
  } as any;

  const { closeDb, migrate, query } = await import("../src/core/db.js");
  const { createTenant, rotateApiKey, updateSettings } = await import("../src/core/tenants.js");
  const { addDocument, search, updateDocument } = await import("../src/core/knowledge.js");
  const { checkFlow, saveFlow } = await import("../src/core/flows.js");
  const { handleEvent } = await import("../src/channels/webhook.js");

  // Local mock Chatwoot server.
  const readBody = (req: IncomingMessage) => new Promise<void>((ok) => {
    req.on("data", () => {});
    req.on("end", ok);
  });
  const cwServer = createServer(async (req, res) => {
    await readBody(req);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"id":1,"payload":[]}');
  });
  await new Promise<void>((ok) => cwServer.listen(0, "127.0.0.1", ok));
  const mockCw = `http://127.0.0.1:${(cwServer.address() as AddressInfo).port}`;

  const suffix = `bench-${Date.now()}`;
  const createdTenantIds: string[] = [];

  try {
    log("Running migrations and seeding multi-tenant benchmark KB...");
    await migrate();

    const topics = [
      ["Shipping and delivery", "Standard shipping within the city costs $8 and takes 24 hours. Express shipping costs $15 and arrives same day. Nationwide delivery takes 3 to 5 business days for $12."],
      ["Returns and refunds", "Products can be returned within 30 days of delivery in original packaging with the receipt. Refunds are processed to the original payment method within 5 business days."],
      ["Warranty policy", "All electronics include a 12-month manufacturer warranty covering defects in materials and workmanship. Accidental damage is excluded."],
      ["Store hours and locations", "Our flagship store in Austin is open Monday through Saturday from 9:00 AM to 7:00 PM. Online support operates every day until 10:00 PM."],
      ["Payment methods", "We accept Visa, Mastercard, American Express, PayPal, Apple Pay, and bank transfers. Cash on delivery is available for orders under $200."],
      ["Wholesale and bulk pricing", "Wholesale discounts start at 12 units per SKU with 20% off retail price. Orders over 50 units qualify for 35% off and free freight."],
      ["Order tracking", "Once your order ships you receive a tracking number by email and WhatsApp. Tracking updates every 6 hours from our courier partners."],
      ["Gift cards and vouchers", "Digital gift cards never expire and can be redeemed online or in-store. Promotional discount codes cannot be combined."],
      ["Account and privacy", "You can export or delete your account data at any time from account settings. We encrypt customer records and never sell personal data."],
      ["Product care instructions", "Wash cotton items in cold water on a gentle cycle and tumble dry low. Leather accessories should be conditioned every 6 months."],
    ];

    // Seed 2 noise tenants (20 docs each, 4 chunks each = 160 chunks) + 1 main bench tenant (40 docs, 4 chunks each = 160 chunks; + 10 topic docs)
    const makeMultiParagraphDoc = (title: string, base: string, idx: number) => {
      const paras = [base];
      for (let p = 1; p <= 5; p++) {
        paras.push(`Section ${p} of ${title} (item ${idx}): Detailed guidelines for policy ${idx}-${p}, covering standard procedures, timelines, eligibility criteria, regional exceptions, documentation requirements, and escalation paths for customer inquiries about ${title.toLowerCase()}.`);
      }
      return paras.join("\n\n");
    };

    const mainTenant = await createTenant({
      slug: `${suffix}-main`,
      name: "Bench Store",
      chatwootUrl: mockCw,
      accountId: 1,
      botToken: "bench-token",
      systemPrompt: "Be concise and helpful.",
      searchLanguage: "english",
    });
    createdTenantIds.push(mainTenant.id);

    for (let t = 0; t < 2; t++) {
      const noise = await createTenant({
        slug: `${suffix}-noise-${t}`,
        name: `Noise Tenant ${t}`,
        searchLanguage: "english",
      });
      createdTenantIds.push(noise.id);
      for (let d = 0; d < 25; d++) {
        const [title, base] = topics[d % topics.length];
        await addDocument(noise.id, {
          title: `${title} #${t}-${d}`,
          content: makeMultiParagraphDoc(title, base, d),
          source: "manual",
        });
      }
    }

    for (let d = 0; d < 40; d++) {
      const [title, base] = topics[d % topics.length];
      await addDocument(mainTenant.id, {
        title: d < topics.length ? title : `${title} Extra ${d}`,
        content: makeMultiParagraphDoc(title, base, d),
        source: "manual",
      });
    }

    // Seed a 12-paragraph doc for reindex measurement.
    const bigParagraphs = Array.from({ length: 12 }, (_, i) =>
      `Clause ${i + 1}: Comprehensive policy section number ${i + 1} describing operational standards, customer rights, processing windows, verification requirements, and support SLAs for reference code POL-${100 + i}. ${"Additional policy context for realistic chunk sizing. ".repeat(8)}`,
    );
    const bigDoc = await addDocument(mainTenant.id, {
      title: "Full Terms and Conditions",
      content: bigParagraphs.join("\n\n"),
      source: "manual",
    });

    // Seed some message history in conversation 500 to test conversation history lookup.
    for (let m = 0; m < 60; m++) {
      await query(
        `INSERT INTO messages (tenant_id, conversation_id, chatwoot_message_id, role, content, handled)
         VALUES ($1, 500, $2, $3, $4, true)`,
        [mainTenant.id, 10000 + m, m % 2 === 0 ? "customer" : "bot", `Historical message ${m} about shipping and orders.`],
      );
    }

    // Refresh planner stats so Postgres uses indexes accurately.
    await query("ANALYZE chunks; ANALYZE documents; ANALYZE messages; ANALYZE agent_events; ANALYZE tenants;");

    const { rows: [chunkCountRow] } = await query<{ total: number; mine: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE tenant_id = $1)::int AS mine FROM chunks`,
      [mainTenant.id],
    );

    // Warm up connection pool.
    await search(mainTenant.id, "warmup shipping query");

    // 1) Hybrid search() — cold (unique queries) vs warm (repeated queries)
    log("Benchmarking hybrid search() (cold & warm)...");
    const queries = [
      "How much is standard shipping within the city?",
      "What is your return window and refund policy?",
      "How long is the manufacturer warranty on electronics?",
      "What are the Austin flagship store opening hours?",
      "Do you accept PayPal or Apple Pay payments?",
      "What is the minimum quantity for wholesale discounts?",
      "How do I get my package tracking number?",
      "Do digital gift cards ever expire?",
      "How can I export or delete my account data?",
      "How should I wash cotton items and care for leather?",
      "How fast is express same day shipping?",
      "Are refunds returned to the original payment method?",
      "Does warranty cover accidental damage?",
      "Until what time does online support operate?",
      "Is cash on delivery allowed for $150 orders?",
      "What discount do orders over 50 units receive?",
      "How often does courier tracking update?",
      "Can promotional discount codes be combined?",
      "Do you encrypt customer records?",
      "How often should leather accessories be conditioned?",
    ];

    const coldSearchMs: number[] = [];
    let coldSearchQueries = 0;
    for (const q of queries) {
      queryCount = 0;
      tracking = true;
      const t0 = performance.now();
      await search(mainTenant.id, q);
      coldSearchMs.push(performance.now() - t0);
      tracking = false;
      coldSearchQueries += queryCount;
    }

    const warmSearchMs: number[] = [];
    for (const q of queries) {
      tracking = true;
      const t0 = performance.now();
      await search(mainTenant.id, q);
      warmSearchMs.push(performance.now() - t0);
      tracking = false;
    }

    // 2) Full webhook handleEvent() hot path (fake LLM, BURST_SECONDS=0)
    log("Benchmarking webhook handleEvent() hot path (20 messages)...");
    const webhookMs: number[] = [];
    const webhookDbMs: number[] = [];
    const webhookQueriesPerMsg: number[] = [];

    for (let i = 0; i < 20; i++) {
      const question = queries[i % 10]; // 10 unique + 10 repeated across conversations
      queryCount = 0;
      queryTimeMs = 0;
      tracking = true;
      const t0 = performance.now();
      const res = await handleEvent(mainTenant, {
        event: "message_created",
        id: 90000 + i,
        message_type: "incoming",
        content: question,
        conversation: { id: 500 + (i % 5), status: "pending" },
      });
      const elapsed = performance.now() - t0;
      tracking = false;
      if (res.action !== "answered" && res.action !== "handoff") {
        throw new Error(`Unexpected handleEvent result: ${JSON.stringify(res)}`);
      }
      webhookMs.push(elapsed);
      webhookDbMs.push(queryTimeMs);
      webhookQueriesPerMsg.push(queryCount);
    }

    // 3) Document reindex: modify 1 of 12 paragraphs in bigDoc.
    log("Benchmarking document reindex (1 of 12 paragraphs changed)...");
    const editedParagraphs = [...bigParagraphs];
    editedParagraphs[6] = "Clause 7 UPDATED: Revised policy section number 7 with updated 48-hour SLA and simplified return authorization flow for reference code POL-106. " + "Additional policy context for realistic chunk sizing. ".repeat(8);
    queryCount = 0;
    tracking = true;
    const r0 = performance.now();
    await updateDocument(mainTenant.id, bigDoc.id, { content: editedParagraphs.join("\n\n") });
    const reindexMs = performance.now() - r0;
    tracking = false;
    const reindexDbQueries = queryCount;

    // 4) HTTP API channel throughput (turns/second through built dist/cli/index.js serve with LLM_PROVIDER=fake)
    log("Benchmarking HTTP API channel throughput (agent + flow turns/sec)...");
    const apiKey = await rotateApiKey(mainTenant.slug);
    const apiPort = await getFreePort();
    const cliPath = join(ROOT, "dist", "cli", "index.js");
    const apiChild = spawn(process.execPath, [cliPath, "serve", "--port", String(apiPort)], {
      cwd: ROOT,
      env: { ...process.env, REPLYLINE_SECRET_KEY: secretKey, LLM_PROVIDER: "fake", EMBEDDING_PROVIDER: "fake", BURST_SECONDS: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const runApiThroughput = async (label: string, totalTurns: number, concurrency: number, makeText: (i: number) => string) => {
      const url = `http://127.0.0.1:${apiPort}/v1/tenants/${mainTenant.slug}/messages`;
      const headers = { "content-type": "application/json", authorization: `Bearer ${apiKey}` };
      // Warm up 10 turns
      for (let i = 0; i < 10; i++) {
        const res = await fetch(url, {
          method: "POST", headers,
          body: JSON.stringify({ conversation_id: `warm-${label}-${i}`, message: { id: `w-${i}`, text: makeText(i) } }),
        });
        if (!res.ok) throw new Error(`API warmup failed (${res.status}): ${await res.text()}`);
      }
      const latencies: number[] = [];
      let next = 0;
      const tStart = performance.now();
      await Promise.all(Array.from({ length: concurrency }, async (_, w) => {
        while (true) {
          const i = next++;
          if (i >= totalTurns) break;
          const t0 = performance.now();
          const res = await fetch(url, {
            method: "POST", headers,
            body: JSON.stringify({
              conversation_id: `tp-${label}-${w}-${i % 4}`,
              message: { id: `${label}-${i}`, text: makeText(i) },
            }),
          });
          if (!res.ok) throw new Error(`API throughput (${label}) failed (${res.status}): ${await res.text()}`);
          await res.json();
          latencies.push(performance.now() - t0);
        }
      }));
      const totalMs = performance.now() - tStart;
      return {
        turns: totalTurns,
        concurrency,
        turnsPerSec: round((totalTurns / totalMs) * 1000, 1),
        p50Ms: round(percentile(latencies, 50), 2),
        p95Ms: round(percentile(latencies, 95), 2),
      };
    };

    let apiAgentThroughput: Awaited<ReturnType<typeof runApiThroughput>>;
    let apiFlowThroughput: Awaited<ReturnType<typeof runApiThroughput>>;
    try {
      await waitForHealth(apiPort, 15_000);
      apiAgentThroughput = await runApiThroughput("agent", 160, 8, (i) => queries[i % 10]);

      const simpleFlow = checkFlow({
        id: "bench-menu",
        start: "m",
        keywords: ["menu"],
        nodes: {
          m: { type: "menu", text: "Hi! Pick one:", options: [{ label: "Hours", next: "h" }, { label: "Done", next: "e" }] },
          h: { type: "message", text: "Open 9-7.", next: "e" },
          e: { type: "end", text: "Bye!" },
        },
      }).flow!;
      await saveFlow(mainTenant.id, simpleFlow);
      await updateSettings(mainTenant.slug, { entry_flow: "bench-menu" });
      apiFlowThroughput = await runApiThroughput("flow", 200, 8, () => "menu");
    } finally {
      apiChild.kill("SIGTERM");
      await new Promise((r) => {
        const timer = setTimeout(() => { apiChild.kill("SIGKILL"); r(undefined); }, 2000);
        apiChild.once("exit", () => { clearTimeout(timer); r(undefined); });
      });
    }

    return {
      skipped: false,
      totalChunksInDb: chunkCountRow.total,
      tenantChunks: chunkCountRow.mine,
      searchColdP50Ms: round(percentile(coldSearchMs, 50), 2),
      searchColdP95Ms: round(percentile(coldSearchMs, 95), 2),
      searchWarmP50Ms: round(percentile(warmSearchMs, 50), 2),
      searchWarmP95Ms: round(percentile(warmSearchMs, 95), 2),
      searchDbQueriesPerCall: round(coldSearchQueries / queries.length, 2),
      webhookP50Ms: round(percentile(webhookMs, 50), 2),
      webhookP95Ms: round(percentile(webhookMs, 95), 2),
      webhookMeanMs: round(mean(webhookMs), 2),
      webhookDbTimeP50Ms: round(percentile(webhookDbMs, 50), 2),
      webhookDbQueriesPerMsg: round(mean(webhookQueriesPerMsg), 1),
      reindexMs: round(reindexMs, 2),
      reindexDbQueries,
      bigDocChunks: bigDoc.chunks,
      apiAgentTurnsPerSec: apiAgentThroughput.turnsPerSec,
      apiAgentP50Ms: apiAgentThroughput.p50Ms,
      apiAgentP95Ms: apiAgentThroughput.p95Ms,
      apiFlowTurnsPerSec: apiFlowThroughput.turnsPerSec,
      apiFlowP50Ms: apiFlowThroughput.p50Ms,
      apiFlowP95Ms: apiFlowThroughput.p95Ms,
    };
  } finally {
    tracking = false;
    pgMod.Client.prototype.query = origQuery;
    if (createdTenantIds.length) {
      await query("DELETE FROM tenants WHERE id = ANY($1::uuid[])", [createdTenantIds]).catch(() => {});
    }
    await closeDb().catch(() => {});
    cwServer.close();
  }
}

async function main() {
  if (!noBuild) {
    log("Building project (pnpm build)...");
    const r = runPnpm(["build"], { stdio: "inherit" });
    if (r.status !== 0) process.exit(r.status ?? 1);
  }

  const { generateKey } = await import("../src/core/secrets.js");
  const secretKey = generateKey();

  const srcLoc = measureSrcLoc(join(ROOT, "src"));
  const footprint = measureProdFootprint();
  const runtime = await measureCliAndServer(secretKey);
  const hotPath = await measureHotPath(secretKey);
  const docker = await measureDocker(secretKey);

  const report = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    srcLoc,
    footprint,
    runtime,
    hotPath,
    docker,
  };

  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("\n=== Replyline Benchmark Results ===");
    console.log(JSON.stringify(report, null, 2));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
