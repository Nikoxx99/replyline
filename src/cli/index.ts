#!/usr/bin/env node
// Replyline CLI: manages tenants, knowledge, tools, evals, secrets and what the agent learns.
import { Command } from "commander";
import { readFileSync, writeFileSync, readdirSync, statSync, mkdirSync, mkdtempSync } from "node:fs";
import { join, extname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { serve } from "@hono/node-server";
import { closeDb, migrate } from "../core/db.js";
import { config } from "../core/config.js";
import {
  resolveTenant, createTenant, updateTenant, updateSettings, listTenants, getTenant, rotatePanelToken, setSearchLanguage, rotateApiKey,
} from "../core/tenants.js";
import {
  addDocument, updateDocument, deleteDocument, listDocuments, getDocument, search, upsertDocument,
} from "../core/knowledge.js";
import { listFaqs, approveFaq, rejectFaq, learnFromConversation } from "../core/learning.js";
import { saveMessage } from "../core/conversations.js";
import { answer } from "../core/agent.js";
import { withTenant } from "../core/budget.js";
import { loadFile, parseMarkdown, crawl, fetchPage, SUPPORTED_EXTENSIONS } from "../core/ingest.js";
import {
  addTool, listTools, getTool, deleteTool, setToolActive, runTool, parseParam, parseHeader, parseBinding, maskHeaders, TOOL_SOURCES,
  type AgentTool, type ToolInput, type ToolParam,
} from "../core/tools.js";
import { addCase, listCases, deleteCase, runEvals, listRuns, parseCasesFile, caseToFile } from "../core/evals.js";
import { getMetrics, CATEGORY_LABELS, pct } from "../core/metrics.js";
import { currentPrivateKey, formatPublicKey, generateKey, hasKey, parsePrivateKey } from "../core/secrets.js";
import { countPlaintext, reencryptAll } from "../core/secret-store.js";
import { createApp, runQueuedTurn } from "../channels/webhook.js";
import { startTurnWorker } from "../core/jobs.js";
import { registerFlowCommands } from "./flows.js";
import { registerConfigCommands } from "./config.js";
import { ChatwootClient } from "../channels/chatwoot.js";

const program = new Command();
program
  .name("replyline")
  .description("AI agents and menu chatbots for any messaging channel, with Chatwoot built in.")
  .version("0.4.0")
  .option("-t, --tenant <slug>", "tenant to work on (or REPLYLINE_TENANT)");

const tenant = () => resolveTenant(program.opts().tenant);
const short = (id: string) => id.slice(0, 8);
const list = (s?: string) => (s ? s.split(",").map((t) => t.trim()).filter(Boolean) : undefined);
const collect = (v: string, prev: string[] = []) => [...prev, v];
const print = (json: boolean, data: unknown, human: () => void) => (json ? console.log(JSON.stringify(data, null, 2)) : human());
const baseUrl = (o: { baseUrl?: string }) => (o.baseUrl ?? config.publicUrl ?? `http://localhost:${config.port}`).replace(/\/$/, "");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const wantsJson = () => process.argv.includes("--json");

function run(fn: (...args: any[]) => Promise<void>) {
  return async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (e: any) {
      // With --json, errors are JSON too, so scripts and AI assistants can read them.
      if (wantsJson()) console.error(JSON.stringify({ error: { message: String(e.message ?? e) } }));
      else console.error(`Error: ${e.message ?? e}`);
      process.exitCode = 1;
    } finally {
      await closeDb().catch(() => {});
    }
  };
}

async function confirm(question: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(`${question} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

/** Opens the text in $EDITOR and returns what was saved. */
function editInEditor(initial: string): string {
  const dir = mkdtempSync(join(tmpdir(), "replyline-"));
  const file = join(dir, "document.md");
  writeFileSync(file, initial);
  const editor = process.env.VISUAL ?? process.env.EDITOR ?? (process.platform === "win32" ? "notepad" : "nano");
  const r = spawnSync(editor, [file], { stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error(`The editor ${editor} exited with an error.`);
  return readFileSync(file, "utf8");
}

const slugify = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
const STATUS = { created: "new", updated: "updated", unchanged: "unchanged" } as const;

/** Reads a key from a file or an environment variable, never from the command line (it would end up in shell history). */
function readKey(file: string | undefined, envVar: string): string | undefined {
  if (file) return readFileSync(file, "utf8").trim();
  return process.env[envVar]?.trim() || undefined;
}

/** A tool without its secret values: masked headers, or none at all on a machine with only the public key. */
const withMaskedHeaders = (x: AgentTool) => ({ ...x, headers: hasKey() ? maskHeaders(x.headers) : {} });

const NO_KEY = "REPLYLINE_SECRET_KEY is not set. Create one with: replyline secrets generate-key";

// ---------------- db ----------------
const db = program.command("db").description("database");
db.command("migrate").description("creates or updates the tables, and encrypts secrets still stored in plain text")
  .action(run(async () => {
    const applied = await migrate();
    console.log(applied.length ? `Migrations applied: ${applied.join(", ")}` : "The database is up to date.");
    if (hasKey()) {
      const r = await reencryptAll();
      if (r.tenantFields || r.tools) console.log(`Encrypted ${plural(r.tenantFields, "tenant secret")} and ${plural(r.tools, "tool header set")}.`);
    } else {
      const n = await countPlaintext();
      if (n) console.warn(`Warning: ${plural(n, "secret")} stored in plain text. Set REPLYLINE_SECRET_KEY and run: replyline secrets encrypt`);
    }
  }));

// ---------------- secrets ----------------
const sec = program.command("secrets").description("post-quantum encryption of the Chatwoot tokens, webhook secrets and tool headers");
sec.command("generate-key").description("prints a new private key (REPLYLINE_SECRET_KEY) and its public key")
  .action(() => {
    const key = generateKey();
    console.log(`REPLYLINE_SECRET_KEY=${key}`);
    console.log(`\n# Public key, for machines that only add tenants and tools (encrypt, never decrypt):`);
    console.log(`REPLYLINE_PUBLIC_KEY=${formatPublicKey(parsePrivateKey(key).public)}`);
    console.error("\nStore the private key in your secret manager. Without it the stored secrets cannot be recovered.");
  });
sec.command("public-key").description("prints the public key of REPLYLINE_SECRET_KEY")
  .action(run(async () => {
    if (!hasKey()) throw new Error(NO_KEY);
    console.log(formatPublicKey(currentPrivateKey().public));
  }));
sec.command("status").description("shows whether a key is set and how many secrets are still in plain text")
  .action(run(async () => {
    console.log(hasKey() ? "REPLYLINE_SECRET_KEY: set" : process.env.REPLYLINE_PUBLIC_KEY ? "REPLYLINE_PUBLIC_KEY: set (encrypt only)" : "No key set");
    if (hasKey()) currentPrivateKey();
    console.log(`Secrets in plain text: ${await countPlaintext()}`);
  }));
sec.command("encrypt").description("encrypts the secrets that are still stored in plain text")
  .action(run(async () => {
    if (!hasKey()) throw new Error(NO_KEY);
    const r = await reencryptAll();
    console.log(`Encrypted ${plural(r.tenantFields, "tenant secret")} and ${plural(r.tools, "tool header set")}.`);
  }));
sec.command("rotate").description("re-encrypts every secret with the current REPLYLINE_SECRET_KEY")
  .option("--old-key-file <path>", "file with the previous private key (or set REPLYLINE_OLD_SECRET_KEY)")
  .action(run(async (o) => {
    if (!hasKey()) throw new Error(NO_KEY);
    const old = readKey(o.oldKeyFile, "REPLYLINE_OLD_SECRET_KEY");
    if (!old) throw new Error("Pass the previous key with --old-key-file <path> or REPLYLINE_OLD_SECRET_KEY.");
    const r = await reencryptAll([old]);
    console.log(`Re-encrypted ${plural(r.tenantFields, "tenant secret")} and ${plural(r.tools, "tool header set")} with the new key.`);
  }));

// ---------------- tenants ----------------
const tn = program.command("tenant").description("tenants (each one with its own knowledge)");
tn.command("create <slug>")
  .requiredOption("-n, --name <name>", "display name of the business")
  .option("--chatwoot-url <url>", "URL of your Chatwoot, e.g. https://chat.example.com")
  .option("--account <id>", "Chatwoot account id", Number)
  .option("--bot-token <token>", "Chatwoot Agent Bot token")
  .option("--instructions <file>", "file with the agent's personality and instructions")
  .option("--language <config>", "full-text search language: simple (any language), english, spanish, portuguese...", "simple")
  .action(run(async (slug, o) => {
    const t = await createTenant({
      slug, name: o.name, chatwootUrl: o.chatwootUrl, accountId: o.account, botToken: o.botToken,
      systemPrompt: o.instructions ? readFileSync(o.instructions, "utf8") : undefined, searchLanguage: o.language,
    });
    console.log(`Tenant "${t.name}" created (${t.slug}).`);
    console.log(`Webhook: ${baseUrl({})}/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`);
  }));
tn.command("edit <slug>")
  .option("-n, --name <name>")
  .option("--chatwoot-url <url>")
  .option("--account <id>", "Chatwoot account id", Number)
  .option("--bot-token <token>")
  .option("--instructions <file>")
  .option("--language <config>", "full-text search language; reindexes the knowledge")
  .option("--burst-seconds <seconds>", "seconds to wait for the customer to finish typing (0 = reply to every message)", Number)
  .option("--handoff-message <text>", "what the agent tells the customer when it hands the conversation to a person")
  .option("--handoff-team <id>", 'Chatwoot team that gets every handoff ("none" to clear)')
  .option("--handoff-labels <labels>", 'labels added on every handoff, comma separated ("none" to clear)')
  .option("--handoff-priority <p>", 'urgent | high | medium | low ("none" to clear)')
  .option("--inboxes <ids>", 'only answer in these Chatwoot inbox ids, comma separated ("all" to clear)')
  .option("--skip-labels <labels>", 'never answer conversations with these labels, comma separated ("none" to clear)')
  .option("--no-human-takeover", "keep answering after a person replies in a Pending conversation")
  .option("--human-takeover", "step aside when a person replies (the default)")
  .option("--max-bot-turns <n>", "bot replies per conversation in 10 minutes before handing off (loop guard; default 15)", Number)
  .action(run(async (slug, o, cmd) => {
    let t = await updateTenant(slug, {
      name: o.name, chatwoot_url: o.chatwootUrl, chatwoot_account_id: o.account, chatwoot_bot_token: o.botToken,
      system_prompt: o.instructions ? readFileSync(o.instructions, "utf8") : undefined,
    });
    if (o.burstSeconds !== undefined && !(o.burstSeconds >= 0 && o.burstSeconds <= 60)) throw new Error("--burst-seconds goes from 0 to 60.");
    if (o.handoffPriority && !["urgent", "high", "medium", "low", "none"].includes(o.handoffPriority)) throw new Error("--handoff-priority: urgent, high, medium, low or none.");
    const clear = (v: string | undefined, none = "none") => (v === undefined ? undefined : v === none ? null : v);
    const ids = (v: string | undefined, none: string) => {
      const c = clear(v, none);
      return c === undefined || c === null ? c : c.split(",").map((x) => Number(x.trim())).filter(Number.isFinite);
    };
    const settings: Record<string, unknown> = {
      burst_seconds: o.burstSeconds, handoff_message: o.handoffMessage,
      handoff_team_id: ids(o.handoffTeam, "none")?.[0] ?? (o.handoffTeam === "none" ? null : undefined),
      handoff_labels: list(clear(o.handoffLabels) ?? undefined) ?? (o.handoffLabels === "none" ? null : undefined),
      handoff_priority: clear(o.handoffPriority),
      inboxes: ids(o.inboxes, "all"),
      skip_labels: list(clear(o.skipLabels) ?? undefined) ?? (o.skipLabels === "none" ? null : undefined),
      max_bot_turns: o.maxBotTurns,
      // Only when the flag was typed: commander sets the default (true) otherwise.
      human_takeover: cmd.getOptionValueSource("humanTakeover") === "cli" ? (o.humanTakeover ? null : false) : undefined,
    };
    if (Object.values(settings).some((v) => v !== undefined)) t = await updateSettings(slug, settings);
    if (o.language) t = await setSearchLanguage(slug, o.language);
    console.log(`Tenant "${t.name}" updated.`);
  }));
tn.command("list").alias("ls").option("--json").action(run(async (o) => {
  const rows = await listTenants();
  const safe = rows.map((t) => ({
    id: t.id, slug: t.slug, name: t.name, chatwoot_url: t.chatwoot_url, chatwoot_account_id: t.chatwoot_account_id,
    search_language: t.search_language, settings: t.settings,
  }));
  print(o.json, safe, () => {
    if (!rows.length) return console.log("No tenants yet. Create one with: replyline tenant create <slug> -n <name>");
    for (const t of rows) console.log(`${t.slug.padEnd(20)} ${t.name}  ${t.search_language}  ${t.chatwoot_url ?? "(no Chatwoot)"}`);
  });
}));
tn.command("webhook <slug>").description("prints the URL to paste into the Chatwoot Agent Bot")
  .option("--base-url <url>", "public URL of this server (or PUBLIC_URL)")
  .action(run(async (slug, o) => {
    const t = await getTenant(slug);
    console.log(`${baseUrl(o)}/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`);
  }));
tn.command("api-key <slug>").description("creates the key for the HTTP API channel, so any app can talk to the agent (the previous key stops working)")
  .option("--base-url <url>", "public URL of this server (or PUBLIC_URL)")
  .action(run(async (slug, o) => {
    const key = await rotateApiKey(slug);
    console.log(`API key (shown once): ${key}\n`);
    console.log(`curl -X POST ${baseUrl(o)}/v1/tenants/${slug}/messages \\
  -H "Authorization: Bearer ${key}" -H "Content-Type: application/json" \\
  -d '{"conversation_id": "user-42", "message": {"id": "m1", "text": "Hi!"}}'`);
  }));
tn.command("panel <slug>").description("creates a private link to the web panel (the previous link stops working)")
  .option("--base-url <url>", "public URL of this server (or PUBLIC_URL)")
  .action(run(async (slug, o) => {
    const token = await rotatePanelToken(slug);
    console.log(`${baseUrl(o)}/panel/${slug}?token=${token}`);
  }));

// ---------------- knowledge ----------------
const kb = program.command("kb").description("what the agent knows about the business");
kb.command("add [file]")
  .description(`adds a document from a file (${SUPPORTED_EXTENSIONS.join(" ")}), a URL or --text`)
  .option("--title <title>")
  .option("--text <text>", "content given directly, instead of a file")
  .option("--tags <list>", "comma separated, e.g. pricing,shipping")
  .action(run(async (file: string | undefined, o) => {
    const t = await tenant();
    if (!file && !o.text) throw new Error("Pass a file, a URL or --text.");
    if (file && /^https?:\/\//i.test(file)) {
      const p = await fetchPage(file);
      const r = await upsertDocument(t.id, { title: o.title ?? p.title, content: p.content, tags: list(o.tags), source: "web", sourceRef: p.url });
      return console.log(`${STATUS[r.status]} ${short(r.id)}  ${o.title ?? p.title}`);
    }
    const parsed = file ? await loadFile(file) : parseMarkdown(o.text, o.title ?? o.text.slice(0, 60));
    if (!parsed.content) throw new Error("No text found in the file (is it a scanned PDF?).");
    const r = await addDocument(t.id, {
      title: o.title ?? parsed.title, content: parsed.content, tags: list(o.tags),
      source: file ? "file" : "manual", sourceRef: file,
    });
    console.log(`Added ${short(r.id)} (${plural(r.chunks, "chunk")}).`);
  }));
kb.command("import <folder>")
  .description(`adds or updates the ${SUPPORTED_EXTENSIONS.join(" ")} files of a folder (importing again never duplicates)`)
  .option("--tags <list>")
  .action(run(async (folder, o) => {
    const t = await tenant();
    const files = readdirSync(folder).filter((f) => SUPPORTED_EXTENSIONS.includes(extname(f).toLowerCase()) && statSync(join(folder, f)).isFile());
    let failed = 0;
    for (const f of files) {
      try {
        const p = await loadFile(join(folder, f));
        if (!p.content) throw new Error("no text");
        // Exported files start with the document id, so the same document gets updated.
        const idPrefix = f.match(/^([0-9a-f]{8})-/)?.[1];
        const r = await upsertDocument(t.id, { ...p, tags: list(o.tags), source: "file", sourceRef: join(folder, f), idPrefix });
        console.log(`${short(r.id)}  ${STATUS[r.status].padEnd(10)} ${p.title}`);
      } catch (e: any) {
        failed++;
        console.error(`Could not read ${f}: ${e.message ?? e}`);
      }
    }
    console.log(`${plural(files.length - failed, "document")} processed${failed ? `, ${failed} failed` : ""}.`);
  }));
kb.command("crawl <url>").description("adds a web page; with --pages it follows links on the same site")
  .option("--pages <n>", "maximum pages to fetch from the same site", Number, 1)
  .option("--tags <list>")
  .action(run(async (url, o) => {
    const t = await tenant();
    let saved = 0;
    const pages = await crawl(url, Math.max(1, Math.min(o.pages, 500)), (p) => {
      if ("error" in p) console.error(`Could not read ${p.url}: ${p.error}`);
    });
    for (const p of pages) {
      const r = await upsertDocument(t.id, { title: p.title, content: p.content, tags: list(o.tags) ?? ["web"], source: "web", sourceRef: p.url });
      saved++;
      console.log(`${short(r.id)}  ${STATUS[r.status].padEnd(10)} ${p.title}  ${p.url}`);
    }
    console.log(`${plural(saved, "page")} in the knowledge base.`);
  }));
kb.command("refresh").description("downloads the web pages again and updates the ones that changed")
  .action(run(async () => {
    const t = await tenant();
    const docs = await listDocuments(t.id, { source: "web" });
    if (!docs.length) return console.log("There are no web pages in the knowledge base.");
    const count = { created: 0, updated: 0, unchanged: 0, failed: 0 };
    for (const d of docs) {
      try {
        const p = await fetchPage(d.source_ref!);
        const r = await upsertDocument(t.id, { title: d.title, content: p.content, source: "web", sourceRef: d.source_ref! });
        count[r.status]++;
        if (r.status !== "unchanged") console.log(`${short(d.id)}  updated  ${d.source_ref}`);
      } catch (e: any) {
        count.failed++;
        console.error(`${short(d.id)}  error  ${d.source_ref}: ${e.message ?? e}`);
      }
    }
    console.log(`${count.updated} updated, ${count.unchanged} unchanged, ${count.failed} failed.`);
  }));
kb.command("list").alias("ls")
  .option("--tag <tag>").option("--source <source>", "manual | file | web | faq").option("--json")
  .action(run(async (o) => {
    const t = await tenant();
    const rows = await listDocuments(t.id, { tag: o.tag, source: o.source });
    print(o.json, rows, () => {
      if (!rows.length) return console.log("No documents yet.");
      for (const d of rows) {
        const state = d.active ? "" : " [disabled]";
        console.log(`${short(d.id)}  v${d.version}  ${d.source.padEnd(6)} ${d.title}${state}  {${d.tags.join(",")}}`);
      }
    });
  }));
kb.command("show <id>").option("--json").action(run(async (id, o) => {
  const t = await tenant();
  const d = await getDocument(t.id, id);
  print(o.json, d, () => console.log(`# ${d.title}\n\n${d.content}\n\n— ${d.id} · v${d.version} · ${d.source} · {${d.tags.join(",")}}`));
}));
kb.command("edit <id>").description("changes a document; with no options it opens in your $EDITOR")
  .option("--title <title>").option("--text <text>").option("--file <file>").option("--tags <list>")
  .action(run(async (id, o) => {
    const t = await tenant();
    const d = await getDocument(t.id, id);
    let patch: { title?: string; content?: string; tags?: string[] } = {
      title: o.title, content: o.text ?? (o.file ? (await loadFile(o.file)).content : undefined), tags: list(o.tags),
    };
    if (!o.title && !o.text && !o.file && !o.tags) {
      const edited = parseMarkdown(editInEditor(`# ${d.title}\n\n${d.content}\n`), d.title);
      if (edited.title === d.title && edited.content === d.content) return console.log("No changes.");
      patch = { title: edited.title, content: edited.content };
    }
    const u = await updateDocument(t.id, d.id, patch);
    console.log(`Document ${short(u.id)} updated to v${u.version}.`);
  }));
kb.command("rm <id>").option("-y, --yes", "do not ask").action(run(async (id, o) => {
  const t = await tenant();
  const d = await getDocument(t.id, id);
  if (!o.yes && !(await confirm(`Delete "${d.title}"?`))) return console.log("Cancelled.");
  await deleteDocument(t.id, d.id);
  console.log(`Deleted ${short(d.id)}.`);
}));
for (const [name, active] of [["enable", true], ["disable", false]] as const) {
  kb.command(`${name} <id>`).description(active ? "uses a document again" : "stops using a document without deleting it")
    .action(run(async (id) => {
      const t = await tenant();
      const d = await updateDocument(t.id, id, { active });
      console.log(`${short(d.id)} ${active ? "enabled" : "disabled"}.`);
    }));
}
kb.command("search <query...>").description("shows what the agent would find")
  .option("-k <n>", "number of results", Number, 5).option("--json")
  .action(run(async (words: string[], o) => {
    const t = await tenant();
    const hits = await search(t.id, words.join(" "), o.k);
    print(o.json, hits, () => {
      if (!hits.length) return console.log("Nothing found.");
      hits.forEach((h, i) => console.log(`\n[${i + 1}] ${h.title}  (${short(h.document_id)}, score ${h.score.toFixed(4)})\n${h.content.slice(0, 300)}`));
    });
  }));
kb.command("export <folder>").description("saves each document as .md (for backups or git)")
  .action(run(async (folder) => {
    const t = await tenant();
    mkdirSync(folder, { recursive: true });
    const rows = await listDocuments(t.id);
    for (const d of rows) writeFileSync(join(folder, `${short(d.id)}-${slugify(d.title)}.md`), `# ${d.title}\n\n${d.content}\n`);
    console.log(`${plural(rows.length, "document")} exported to ${folder}.`);
  }));

// ---------------- tools ----------------
const tl = program.command("tool").description("calls to the business API that the agent can make (orders, stock...)");
tl.command("add <name>").description("creates or replaces a tool")
  .requiredOption("-d, --description <text>", "what it does and when to use it: the agent decides with this")
  .requiredOption("--url <url>", "API URL; accepts {param}, e.g. https://api.example.com/orders/{number}")
  .option("--method <method>", "GET or POST", "GET")
  .option("--param <spec>", 'parameter "name:type:description" (type string|number|boolean; "name?" when optional). Repeatable', collect)
  .option("--header <spec>", 'header "Name: value", e.g. "Authorization: Bearer xyz" (stored encrypted). Repeatable', collect)
  .option("--bind <name=source>", `fills a parameter from the conversation, hidden from the model (${TOOL_SOURCES.join(", ")}). Repeatable`, collect)
  .action(run(async (name, o) => {
    const t = await tenant();
    const method = String(o.method).toUpperCase();
    if (method !== "GET" && method !== "POST") throw new Error("The method must be GET or POST.");
    const parameters: ToolParam[] = (o.param ?? []).map(parseParam);
    for (const [pname, source] of (o.bind ?? []).map(parseBinding)) {
      const p = parameters.find((x) => x.name === pname);
      if (p) p.from = source;
      else parameters.push({ name: pname, type: "string", description: pname, required: true, from: source });
    }
    const tool = await addTool(t.id, {
      name, description: o.description, method, url: o.url,
      parameters, headers: Object.fromEntries((o.header ?? []).map(parseHeader)),
    });
    console.log(`Tool ${tool.name} is ready. Try it with: replyline tool test ${tool.name}`);
  }));
tl.command("import <file>").description("creates or replaces tools from a JSON file (see examples/tools.json)")
  .action(run(async (file) => {
    const t = await tenant();
    const data = JSON.parse(readFileSync(file, "utf8"));
    const items: any[] = Array.isArray(data) ? data : [data];
    for (const it of items) {
      const input: ToolInput = {
        name: it.name, description: it.description, method: String(it.method ?? "GET").toUpperCase() as "GET" | "POST",
        url: it.url, headers: it.headers ?? {},
        parameters: (it.parameters ?? []).map((p: any) => typeof p === "string" ? parseParam(p) : {
          name: p.name, type: p.type ?? "string", description: p.description ?? p.name, required: p.required ?? true,
          ...(p.from ? { from: p.from } : {}),
        }),
      };
      const r = await addTool(t.id, input);
      console.log(`${r.name}  ${r.method} ${r.url}`);
    }
    console.log(`${plural(items.length, "tool")} imported.`);
  }));
tl.command("list").alias("ls").option("--json").action(run(async (o) => {
  const t = await tenant();
  const rows = (await listTools(t.id)).map(withMaskedHeaders);
  print(o.json, rows, () => {
    if (!rows.length) return console.log("No tools yet. Add one with: replyline tool add <name> -d ... --url ...");
    for (const x of rows) {
      console.log(`${x.name.padEnd(24)} ${x.method.padEnd(4)} ${x.url}${x.active ? "" : "  [disabled]"}\n${" ".repeat(25)}${x.description}`);
    }
  });
}));
tl.command("show <name>").option("--json").action(run(async (name, o) => {
  const t = await tenant();
  const x = await getTool(t.id, name);
  const safe = withMaskedHeaders(x);
  print(o.json, safe, () => {
    console.log(`${x.name}  ${x.method} ${x.url}${x.active ? "" : "  [disabled]"}\n${x.description}`);
    for (const p of x.parameters) {
      console.log(`  - ${p.name} (${p.type}${p.required ? "" : ", optional"}${p.from ? `, from ${p.from}` : ""}): ${p.description}`);
    }
    for (const [k, v] of Object.entries(safe.headers)) console.log(`  ${k}: ${v}`);
  });
}));
tl.command("test <name>").description("calls the API with test values and shows what the agent would see")
  .option("--param <k=v>", "value of a parameter. Repeatable", collect)
  .action(run(async (name, o) => {
    const t = await tenant();
    const x = await getTool(t.id, name);
    const args: Record<string, unknown> = {};
    for (const kv of o.param ?? []) {
      const i = kv.indexOf("=");
      if (i < 1) throw new Error(`Use --param name=value (got "${kv}").`);
      const k = kv.slice(0, i);
      const type = x.parameters.find((p) => p.name === k)?.type;
      const v = kv.slice(i + 1);
      args[k] = type === "number" ? Number(v) : type === "boolean" ? v === "true" : v;
    }
    console.log(await runTool(x, args));
  }));
for (const [verb, active] of [["enable", true], ["disable", false]] as const) {
  tl.command(`${verb} <name>`).action(run(async (name) => {
    const t = await tenant();
    await setToolActive(t.id, name, active);
    console.log(`${name} ${active ? "enabled" : "disabled"}.`);
  }));
}
tl.command("rm <name>").option("-y, --yes", "do not ask").action(run(async (name, o) => {
  const t = await tenant();
  await getTool(t.id, name);
  if (!o.yes && !(await confirm(`Delete the tool ${name}?`))) return console.log("Cancelled.");
  await deleteTool(t.id, name);
  console.log(`Deleted ${name}.`);
}));

// ---------------- learning ----------------
const faq = program.command("faq").description("FAQs learned from resolved chats, waiting for review");
faq.command("pending").option("--status <status>", "pending | approved | rejected | all", "pending").option("--json")
  .action(run(async (o) => {
    const t = await tenant();
    const rows = await listFaqs(t.id, o.status);
    print(o.json, rows, () => {
      if (!rows.length) return console.log("No FAQs with that status.");
      for (const f of rows) console.log(`\n${short(f.id)}  [${f.status}]  conversation ${f.conversation_id ?? "-"}\nQ: ${f.question}\nA: ${f.answer}`);
    });
  }));
faq.command("approve <id>").description("adds it to the knowledge base; you can fix it first")
  .option("--question <text>").option("--answer <text>")
  .action(run(async (id, o) => {
    const t = await tenant();
    const r = await approveFaq(t.id, id, { question: o.question, answer: o.answer });
    console.log(`FAQ ${short(r.faqId)} approved and added as document ${short(r.documentId)}.`);
  }));
faq.command("reject <id>").action(run(async (id) => {
  const t = await tenant();
  const f = await rejectFaq(t.id, id);
  console.log(`FAQ ${short(f.id)} rejected.`);
}));
faq.command("learn <conversation>").description("proposes FAQs from a stored conversation")
  .option("--from-chatwoot", "fetches the messages from the Chatwoot API first")
  .action(run(async (conv, o) => {
    const t = await tenant();
    const id = Number(conv);
    if (o.fromChatwoot) {
      const msgs = await new ChatwootClient(t).listMessages(id);
      for (const m of msgs) {
        if (m.private || !m.content || ![0, 1].includes(m.message_type)) continue;
        const role = m.message_type === 0 ? "customer" : m.sender?.type === "agent_bot" ? "bot" : "human";
        await saveMessage(t.id, { conversationId: id, chatwootMessageId: m.id, role, content: m.content, handled: true });
      }
    }
    const faqs = await withTenant(t, () => learnFromConversation(t.id, id));
    console.log(faqs.length ? `${plural(faqs.length, "FAQ")} proposed. Review them with: replyline faq pending` : "No reusable FAQ came out of it.");
  }));

// ---------------- evals ----------------
const ev = program.command("eval").description("test questions that measure the agent before you change something");
ev.command("add <question>")
  .option("--expect <kind>", "answer | handoff", "answer")
  .option("--must-include <list>", "words that must appear in the answer, comma separated")
  .option("--avoid <list>", "words that must not appear, comma separated")
  .option("--source <document>", "title or id of the document it should find")
  .action(run(async (question, o) => {
    const t = await tenant();
    if (!["answer", "handoff"].includes(o.expect)) throw new Error('--expect must be "answer" or "handoff".');
    const c = await addCase(t.id, {
      question, expect: o.expect, mustInclude: list(o.mustInclude), mustNotInclude: list(o.avoid), expectedSource: o.source,
    });
    console.log(`Eval ${short(c.id)} added.`);
  }));
ev.command("import <file>").description("adds evals from a JSON file (see examples/evals.json)")
  .action(run(async (file) => {
    const t = await tenant();
    const cases = parseCasesFile(readFileSync(file, "utf8"));
    for (const c of cases) await addCase(t.id, c);
    console.log(`${plural(cases.length, "eval")} added.`);
  }));
ev.command("export <file>").action(run(async (file) => {
  const t = await tenant();
  const cases = await listCases(t.id);
  writeFileSync(file, JSON.stringify(cases.map(caseToFile), null, 2) + "\n");
  console.log(`${plural(cases.length, "eval")} exported to ${file}.`);
}));
ev.command("list").alias("ls").option("--json").action(run(async (o) => {
  const t = await tenant();
  const rows = await listCases(t.id);
  print(o.json, rows, () => {
    if (!rows.length) return console.log('No evals yet. Add one with: replyline eval add "<question>" --must-include ...');
    for (const c of rows) {
      const want = c.expect === "handoff" ? "→ handoff" : `→ answer${c.must_include.length ? ` with ${c.must_include.join(", ")}` : ""}`;
      console.log(`${short(c.id)}  ${c.question}  ${want}${c.expected_source ? `  (source: ${c.expected_source})` : ""}`);
    }
  });
}));
ev.command("rm <id>").action(run(async (id) => {
  const t = await tenant();
  const c = await deleteCase(t.id, id);
  console.log(`Eval ${short(c.id)} deleted.`);
}));
ev.command("run").description("asks the agent every question and grades the answers")
  .option("--min <ratio>", "exit with code 1 when fewer than this ratio pass, e.g. 0.9", Number)
  .option("--json")
  .action(run(async (o) => {
    const t = await tenant();
    const r = await runEvals(t, o.json ? undefined : (x) => {
      console.log(`${x.passed ? "✓" : "✗"} ${x.question}${x.passed ? "" : `\n    ${x.failures.join("; ")}\n    answer: ${(x.reason ?? x.reply).slice(0, 200)}`}`);
    });
    print(o.json, r, () => console.log(`\n${r.passed} of ${r.total} pass (${pct(r.passed / r.total)}) with ${r.model}.`));
    if (o.min !== undefined && r.passed / r.total < o.min) {
      console.error(`Below the minimum of ${pct(o.min)}.`);
      process.exitCode = 1;
    }
  }));
ev.command("history").option("-n <n>", "how many runs", Number, 10).option("--json").action(run(async (o) => {
  const t = await tenant();
  const runs = await listRuns(t.id, o.n);
  print(o.json, runs, () => {
    if (!runs.length) return console.log("No eval runs yet.");
    for (const r of runs) console.log(`${new Date(r.created_at).toISOString().slice(0, 16).replace("T", " ")}  ${String(r.passed).padStart(3)}/${r.total}  ${pct(r.passed / r.total).padStart(4)}  ${r.model}`);
  });
}));

// ---------------- metrics ----------------
program.command("metrics").description("resolution without a human, handoff reasons and unanswered questions")
  .option("--days <n>", "period in days", Number, 30).option("--json")
  .action(run(async (o) => {
    const t = await tenant();
    const m = await getMetrics(t.id, o.days);
    print(o.json, m, () => {
      console.log(`Last ${m.days} days\n`);
      console.log(`Conversations handled      ${m.conversations}`);
      console.log(`Resolved without a human   ${pct(m.resolutionRate)} (${m.withoutHuman})`);
      console.log(`Bot answers                ${m.answers}`);
      console.log(`Handed to a human          ${m.handoffs}`);
      if (m.handoffReasons.length) {
        console.log("\nHandoff reasons");
        for (const r of m.handoffReasons) console.log(`  ${String(r.count).padStart(4)}  ${CATEGORY_LABELS[r.category] ?? r.category}`);
      }
      if (m.unanswered.length) {
        console.log("\nUnanswered questions (add them to the knowledge base)");
        for (const u of m.unanswered) console.log(`  ${String(u.count).padStart(4)}  ${u.question}`);
      }
      if (m.topDocuments.length) {
        console.log("\nMost used documents");
        for (const d of m.topDocuments) console.log(`  ${String(d.count).padStart(4)}  ${d.title}`);
      }
      if (m.tools.length) {
        console.log("\nTools");
        for (const x of m.tools) console.log(`  ${String(x.count).padStart(4)}  ${x.name}`);
      }
      if (m.media.length) {
        console.log("\nImages and voice notes");
        for (const x of m.media) console.log(`  ${x.kind.padEnd(6)} ${x.ok} read, ${x.failed} failed`);
      }
    });
  }));

// ---------------- ask and serve ----------------
program.command("ask <text...>").description("asks the agent from the terminal")
  .option("--json")
  .action(run(async (words: string[], o) => {
    const t = await tenant();
    const r = await answer(t, [], words.join(" "));
    print(o.json, r, () => {
      console.log(r.kind === "handoff" ? `→ Would hand off to a human (${r.category}: ${r.reason})\n${r.text}` : r.text);
      if (r.tools.length) console.log(`\nTools: ${r.tools.map((x) => `${x.name}(${JSON.stringify(x.input)})`).join("; ")}`);
      if (r.sources.length) console.log(`\nSources: ${r.sources.map((s) => `${s.title} (${short(s.document_id)})`).join("; ")}`);
    });
  }));
registerFlowCommands(program, { tenant, run, print, baseUrl, confirm });
registerConfigCommands(program, { tenant, run, print, baseUrl, confirm });

program.command("serve").description("starts the server: Chatwoot webhooks, the HTTP API channel, the web panel and the turn worker")
  .option("-p, --port <port>", "port", Number, config.port)
  .action(async (o) => {
    // Fail at startup, not on the first webhook: every tenant needs the key to read its secrets.
    try {
      if (!hasKey()) throw new Error(NO_KEY);
      currentPrivateKey();
    } catch (e: any) {
      console.error(`Error: ${e.message ?? e}`);
      process.exit(1);
    }
    const app = createApp();
    const server = serve({ fetch: app.fetch, port: o.port });
    // Picks up turns left behind by a crash, a deploy or a failure, and retries them.
    const worker = startTurnWorker(runQueuedTurn);
    console.log(`Replyline listening on http://localhost:${o.port}`);

    // Deploys send SIGTERM: stop taking work, let turns in progress finish, then close the database.
    let closing = false;
    const shutdown = async (signal: string) => {
      if (closing) return;
      closing = true;
      console.log(`${signal}: finishing turns in progress...`);
      server.close();
      await worker.stop();
      await closeDb().catch(() => {});
      process.exit(0);
    };
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("SIGINT", () => void shutdown("SIGINT"));
  });

program.parseAsync();
