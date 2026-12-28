// CLI subcommands: tenants, knowledge, tools, FAQs, evals, flows, Chatwoot setup, config as code, budgets and usage.
// Every command that prints data takes --json so people and AI assistants can drive Replyline alike.
// Lazy-loaded on demand so `--help`, `secrets generate-key`, and `serve` stay minimal.
import { parseArgs, type ParseArgsConfig } from "node:util";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { closeDb } from "../core/db.js";
import { config } from "../core/config.js";
import { resolveTenant, createTenant, updateTenant, updateSettings, listTenants, getTenant, rotatePanelToken, setSearchLanguage, rotateApiKey, type Tenant } from "../core/tenants.js";
import { addDocument, updateDocument, deleteDocument, listDocuments, getDocument, search, upsertDocument } from "../core/knowledge.js";
import { listFaqs, approveFaq, rejectFaq, learnFromConversation } from "../core/learning.js";
import { queueExamples, recentPairs, selectPairs, listExamples, reviewExample, exportExamples } from "../core/examples.js";
import { approvedReviews } from "../core/reviews.js";
import { exportFeedback, importComparisons } from "../core/feedback.js";
import { exampleTurns } from "../channels/chatwoot.js";
import { saveMessage } from "../core/conversations.js";
import { answer, classifyOption } from "../core/agent.js";
import { loadFile, parseMarkdown, fetchPage } from "../core/ingest.js";
import { addTool, listTools, getTool, deleteTool, setToolActive, runTool, parseParam, parseHeader, parseBinding, maskHeaders, type AgentTool, type ToolParam } from "../core/tools.js";
import { addCase, listCases, deleteCase, runEvals, listRuns, parseCasesFile, caseToFile } from "../core/evals.js";
import { getMetrics, CATEGORY_LABELS, pct } from "../core/metrics.js";
import { currentPrivateKey, formatPublicKey, hasKey } from "../core/secrets.js";
import { countPlaintext, reencryptAll } from "../core/secret-store.js";
import { checkFlow, deleteFlow, flowJsonSchema, getFlow, listFlows, saveFlow, setFlowActive, stepFlow, stripAccents, type Flow, type FlowStep, type Session } from "../core/flows.js";
import { handleApiMessage } from "../channels/api.js";
import { ChatwootAdmin, ChatwootClient } from "../channels/chatwoot.js";
import { budgetOf, budgetShare, dailyUsage, hasLimit, monthUsage, overBudget, pricesOf, withTenant, type Budget } from "../core/budget.js";
import { cliError, migrateWhenReady } from "./database.js";
import { apiRequest, init } from "./init.js";
import { doctor } from "./doctor.js";
import { importKnowledge, importTools } from "./imports.js";
import { checkPublicUrl, chooseInboxes, inboxStatus, serverUrl, statusHelp } from "./chatwoot.js";

type OptsSpec = NonNullable<ParseArgsConfig["options"]>;
type Ctx = { args: string[]; tenant: () => Promise<Tenant>; target?: string };

const short = (id: string) => id.slice(0, 8);
const list = (s?: string) => (s ? s.split(",").map((t) => t.trim()).filter(Boolean) : undefined);
const print = (json: boolean, data: unknown, human: () => void) => (json ? console.log(JSON.stringify(data, null, 2)) : human());
const baseUrl = (v?: string) => (v ?? config.publicUrl ?? `http://localhost:${config.port}`).replace(/\/$/, "");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const slugify = (s: string) => stripAccents(s).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
const STATUS = { created: "new", updated: "updated", unchanged: "unchanged" } as const;
const NO_KEY = "REPLYLINE_SECRET_KEY is not set. Create one with: replyline secrets generate-key";
/** A tool without its secret values: masked headers, or none at all on a machine with only the public key. */
const withMaskedHeaders = (x: AgentTool) => ({ ...x, headers: hasKey() ? maskHeaders(x.headers) : {} });
const need = (p: string[], i: number, name: string) => { if (!p[i]) throw new Error(`Missing required argument <${name}>.`); return p[i]; };
const numOpt = (v: unknown, def?: number) => (v === undefined ? def : Number(v));
const readJson = (file: string): unknown => {
  const text = readFileSync(file, "utf8");
  try { return JSON.parse(text); } catch (e: any) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
};

/** Compact option spec: "n:name flag? repeat*" (? = boolean, * = multiple string, s:name = short). */
function parse(args: string[], spec = "", req: string[] = []) {
  const options: OptsSpec = { help: { type: "boolean", short: "h" }, json: { type: "boolean" } };
  for (const tok of spec.split(" ").filter(Boolean)) {
    const multiple = tok.endsWith("*"), bool = tok.endsWith("?");
    const clean = multiple || bool ? tok.slice(0, -1) : tok;
    const [s, name] = clean.includes(":") ? clean.split(":") : [undefined, clean];
    options[name] = { type: bool ? "boolean" : "string", ...(s ? { short: s } : {}), ...(multiple ? { multiple: true } : {}) };
  }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options });
  const v = values as Record<string, any>;
  if (v.help) {
    console.log("Options:\n" + Object.entries(options).map(([k, o]) => `  ${o.short ? `-${o.short}, ` : ""}--${k}${o.type === "string" ? " <value>" : ""}`).join("\n"));
    process.exit(0);
  }
  for (const r of req) if (v[r] === undefined) throw new Error(`Missing required option --${r}.`);
  return { v, p: positionals };
}

async function confirm(q: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(`${q} [y/N] `);
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

async function interactiveLoop(banner: string, onTurn: (say: string) => Promise<boolean>) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  console.log(`${banner}\n`);
  try { for (;;) { const say = (await rl.question("you> ")).trim(); if (!say || (await onTurn(say))) break; } } finally { rl.close(); }
}

/** Opens the text in $EDITOR and returns what was saved. */
function editInEditor(initial: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "replyline-")), "document.md");
  writeFileSync(file, initial);
  const ed = process.env.VISUAL ?? process.env.EDITOR ?? (process.platform === "win32" ? "notepad" : "nano");
  if (spawnSync(ed, [file], { stdio: "inherit", shell: process.platform === "win32" }).status !== 0) throw new Error(`The editor ${ed} exited with an error.`);
  return readFileSync(file, "utf8");
}

async function adminToken() {
  if (process.env.CHATWOOT_API_TOKEN?.trim()) return process.env.CHATWOOT_API_TOKEN.trim();
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    const piped = Buffer.concat(chunks).toString("utf8").trim();
    if (piped) return piped;
  }
  throw new Error("Set CHATWOOT_API_TOKEN (Chatwoot → Profile settings → Access token) or pipe it on stdin. It is used once and never stored.");
}

/** Only send a personal token to the server the operator explicitly chose. */
async function historyReader(t: Tenant, url?: string) {
  if (!t.chatwoot_url || !t.chatwoot_account_id) throw new Error("Connect this tenant to Chatwoot first.");
  if (url !== undefined && serverUrl(url, "--url") !== serverUrl(t.chatwoot_url, "Chatwoot URL"))
    throw new Error("--url must match this tenant's Chatwoot server.");
  const reader = url === undefined ? new ChatwootClient(t) :
    new ChatwootAdmin(serverUrl(url, "--url"), t.chatwoot_account_id, await adminToken());
  return async (id: number) => {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Use a positive conversation number.");
    const messages = await reader.listMessages(id).catch((err) => {
      if (url === undefined && [401,403].includes(err.status))
        throw new Error("Chatwoot needs a personal token to read history. Pass --url <Chatwoot server> and supply CHATWOOT_API_TOKEN or pipe the token on stdin.");
      throw err;
    });
    const allowed = t.settings.inboxes;
    if (Array.isArray(allowed) && allowed.length && messages.some(m => !allowed.includes(m.inbox_id)))
      throw new Error("This conversation is outside the tenant's inboxes.");
    return messages;
  };
}

function describeStep(step: FlowStep) {
  const lines: string[] = [];
  for (const o of step.outputs) {
    lines.push(`bot> ${o.text.replace(/\n/g, "\n     ")}`);
    if (o.items) lines.push(`     [buttons: ${o.items.map((x) => x.title).join(" | ")}]`);
  }
  for (const e of step.effects) lines.push(`     (${e.type}: ${JSON.stringify({ ...e, type: undefined })})`);
  const n = step.next;
  if (n.kind === "handoff") lines.push(`     → hand off to a person (${n.category}): ${n.reason}\n     note: ${n.note.replace(/\n/g, "; ")}`);
  if (n.kind === "agent") lines.push(n.question ? `     → the AI agent answers: "${n.question}"` : "     → the AI agent takes over from here");
  if (n.kind === "end") lines.push("     → end of flow");
  return [...lines, `     nodes: ${step.trace.join(" → ")}`].join("\n");
}

const requireKey = () => { if (!hasKey()) throw new Error(NO_KEY); };
const printList = <T>(json: boolean, rows: T[], empty: string, fmt: (r: T) => string, jsonData: unknown = rows) =>
  print(json, jsonData, () => { if (!rows.length) console.log(empty); else for (const r of rows) console.log(fmt(r)); });
const writeOrLog = (out: string | undefined, content: string, msg: string) => { if (out) { writeFileSync(out, `${content}\n`); console.log(msg); } else console.log(content); };
const toggle = (fn: (tid: string, id: string, active: boolean) => Promise<unknown>, active: boolean, fmt = (id: string) => id) =>
  async ({ args, tenant }: Ctx) => { const id = need(parse(args).p, 0, "id"); await fn((await tenant()).id, id, active); console.log(`${fmt(id)} ${active ? "enabled" : "disabled"}.`); };

const COMMANDS: Record<string, (c: Ctx) => Promise<void>> = {
  init: async ({ args, target }) => { await init(Boolean(parse(args).v.json), target); },
  doctor: async ({ args }) => { await doctor(Boolean(parse(args).v.json)); },
  "db migrate": async ({ args }) => {
    const json = Boolean(parse(args).v.json);
    const applied = await migrateWhenReady(json);
    const encrypted = hasKey() ? await reencryptAll() : null;
    const plaintext = encrypted ? 0 : await countPlaintext();
    print(json, { applied, encrypted, plaintext }, () => {
      console.log(applied.length ? `Migrations applied: ${applied.join(", ")}` : "The database is up to date.");
      if (encrypted && (encrypted.tenantFields || encrypted.tools)) console.log(`Encrypted ${plural(encrypted.tenantFields, "tenant secret")} and ${plural(encrypted.tools, "tool header set")}.`);
      if (plaintext) console.warn(`Warning: ${plural(plaintext, "secret")} stored in plain text. Set REPLYLINE_SECRET_KEY and run: replyline secrets encrypt`);
    });
  },
  // ---------------- secrets ----------------
  "secrets public-key": async ({ args }) => {
    const { v } = parse(args); requireKey();
    const key = formatPublicKey(currentPrivateKey().public);
    print(Boolean(v.json), { REPLYLINE_PUBLIC_KEY: key }, () => console.log(key));
  },
  "secrets status": async ({ args }) => {
    const { v } = parse(args);
    if (hasKey()) currentPrivateKey();
    const plaintext = await countPlaintext();
    print(Boolean(v.json), { private_key: hasKey(), public_key: Boolean(process.env.REPLYLINE_PUBLIC_KEY), plaintext }, () => {
      console.log(hasKey() ? "REPLYLINE_SECRET_KEY: set" : process.env.REPLYLINE_PUBLIC_KEY ? "REPLYLINE_PUBLIC_KEY: set (encrypt only)" : "No key set");
      console.log(`Secrets in plain text: ${plaintext}`);
    });
  },
  "secrets encrypt": async ({ args }) => {
    const { v } = parse(args); requireKey();
    const r = await reencryptAll();
    print(Boolean(v.json), r, () => console.log(`Encrypted ${plural(r.tenantFields, "tenant secret")} and ${plural(r.tools, "tool header set")}.`));
  },
  "secrets rotate": async ({ args }) => {
    const { v } = parse(args, "old-key-file"); requireKey();
    // Reads the previous key from a file or env var, never from a CLI flag (it would end up in shell history).
    const old = v["old-key-file"] ? readFileSync(v["old-key-file"], "utf8").trim() : process.env.REPLYLINE_OLD_SECRET_KEY?.trim();
    if (!old) throw new Error("Pass the previous key with --old-key-file <path> or REPLYLINE_OLD_SECRET_KEY.");
    const r = await reencryptAll([old]);
    print(Boolean(v.json), r, () => console.log(`Re-encrypted ${plural(r.tenantFields, "tenant secret")} and ${plural(r.tools, "tool header set")} with the new key.`));
  },
  // ---------------- tenants ----------------
  "tenant create": async ({ args }) => {
    const { v, p } = parse(args, "n:name chatwoot-url account bot-token instructions language", ["name"]);
    const t = await createTenant({
      slug: need(p, 0, "slug"), name: v.name, chatwootUrl: v["chatwoot-url"], accountId: numOpt(v.account),
      botToken: v["bot-token"], systemPrompt: v.instructions ? readFileSync(v.instructions, "utf8") : undefined, searchLanguage: v.language ?? "simple",
    });
    const webhook = `${baseUrl()}/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`;
    print(Boolean(v.json), { name: t.name, slug: t.slug, webhook }, () => console.log(`Tenant "${t.name}" created (${t.slug}).\nWebhook: ${webhook}`));
  },
  "tenant edit": async ({ args }) => {
    const { v, p } = parse(args, "n:name chatwoot-url account bot-token instructions language burst-seconds quick-reply-seconds handoff-message takeover-note handoff-team handoff-labels handoff-priority inboxes only-contacts skip-labels no-human-takeover? human-takeover? max-bot-turns whole-knowledge review-replies observe observe-model");
    const slug = need(p, 0, "slug"), burst = numOpt(v["burst-seconds"]), quick = v["quick-reply-seconds"] === "none" ? null : numOpt(v["quick-reply-seconds"]);
    if (burst !== undefined && !(burst >= 0 && burst <= 60)) throw new Error("--burst-seconds goes from 0 to 60.");
    if (typeof quick === "number" && !(quick >= 0 && quick <= 60)) throw new Error("--quick-reply-seconds goes from 0 to 60, or none.");
    const review = v["review-replies"];
    if (review !== undefined && review !== "on" && review !== "off") throw new Error("--review-replies takes on or off.");
    if (v.observe !== undefined && v.observe !== "on" && v.observe !== "off") throw new Error("--observe takes on or off.");
    const whole = v["whole-knowledge"] === "default" ? null : numOpt(v["whole-knowledge"]);
    if (typeof whole === "number" && !(whole >= 0)) throw new Error("--whole-knowledge takes a size in bytes, 0 to always search, or default.");
    if (v["handoff-priority"] && !["urgent", "high", "medium", "low", "none"].includes(v["handoff-priority"])) throw new Error("--handoff-priority: urgent, high, medium, low or none.");
    let t = await updateTenant(slug, { name: v.name, chatwoot_url: v["chatwoot-url"], chatwoot_account_id: numOpt(v.account), chatwoot_bot_token: v["bot-token"], system_prompt: v.instructions ? readFileSync(v.instructions, "utf8") : undefined });
    const clr = (x?: string, none = "none") => (x === undefined ? undefined : x === none ? null : x);
    const ids = (x?: string, none = "none") => { const c = clr(x, none); return c === undefined || c === null ? c : c.split(",").map((s) => Number(s.trim())).filter(Number.isFinite); };
    const phones = (x?: string) => {
      const c = list(clr(x, "all") ?? undefined);
      const bad = c?.find((p) => !/^\+?[\d\s().-]+$/.test(p) || p.replace(/\D/g, "").length < 8);
      // An empty or mistyped list would open the bot to everyone.
      if (bad || (x !== undefined && x !== "all" && !c?.length)) throw new Error(`--only-contacts takes phone numbers with country code, e.g. +15550102030${bad ? ` (got "${bad}")` : ""}, or all.`);
      return x === "all" ? null : c;
    };
    const settings: Record<string, unknown> = {
      burst_seconds: burst, quick_reply_seconds: quick, handoff_message: v["handoff-message"], takeover_note: clr(v["takeover-note"]),
      handoff_team_id: ids(v["handoff-team"])?.[0] ?? (v["handoff-team"] === "none" ? null : undefined),
      handoff_labels: list(clr(v["handoff-labels"]) ?? undefined) ?? (v["handoff-labels"] === "none" ? null : undefined),
      handoff_priority: clr(v["handoff-priority"]), inboxes: ids(v.inboxes, "all"),
      skip_labels: list(clr(v["skip-labels"]) ?? undefined) ?? (v["skip-labels"] === "none" ? null : undefined),
      only_contacts: phones(v["only-contacts"]),
      max_bot_turns: numOpt(v["max-bot-turns"]), human_takeover: v["no-human-takeover"] ? false : v["human-takeover"] ? null : undefined,
      whole_knowledge_bytes: whole,
      // Drafts are read in Feedback, so observing opens it unless told otherwise.
      review_replies: review === undefined ? (v.observe === "on" ? true : undefined) : review === "on" ? true : null,
      observe: v.observe === undefined ? undefined : v.observe === "on" ? true : null, observe_model: clr(v["observe-model"]),
    };
    if (Object.values(settings).some((x) => x !== undefined)) t = await updateSettings(slug, settings);
    if (v.language) t = await setSearchLanguage(slug, v.language);
    print(Boolean(v.json), { name: t.name, slug: t.slug }, () => console.log(`Tenant "${t.name}" updated.`));
  },
  "tenant list": async ({ args }) => {
    const { v } = parse(args), rows = await listTenants();
    printList(Boolean(v.json), rows, "No tenants yet. Create one with: replyline tenant create <slug> -n <name>",
      (t) => `${t.slug.padEnd(20)} ${t.name}  ${t.search_language}  ${t.chatwoot_url ?? "(no Chatwoot)"}`,
      rows.map(({ id, slug, name, chatwoot_url, chatwoot_account_id, search_language, settings }) => ({ id, slug, name, chatwoot_url, chatwoot_account_id, search_language, settings })));
  },
  "tenant webhook": async ({ args }) => {
    const { v, p } = parse(args, "base-url"), t = await getTenant(need(p, 0, "slug"));
    const webhook = `${baseUrl(v["base-url"])}/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`;
    print(Boolean(v.json), { webhook }, () => console.log(webhook));
  },
  "tenant panel": async ({ args }) => {
    const { v, p } = parse(args, "base-url"), slug = need(p, 0, "slug");
    const url = `${baseUrl(v["base-url"])}/panel/${slug}?token=${await rotatePanelToken(slug)}`;
    print(Boolean(v.json), { url }, () => console.log(url));
  },
  "tenant api-key": async ({ args }) => {
    const { v, p } = parse(args, "base-url"), slug = need(p, 0, "slug"), key = await rotateApiKey(slug);
    const curl = apiRequest(baseUrl(v["base-url"]), slug, key);
    print(Boolean(v.json), { api_key: key, curl }, () => console.log(`API key (shown once): ${key}\n\n${curl}`));
  },
  // ---------------- knowledge ----------------
  "kb add": async ({ args, tenant }) => {
    const { v, p } = parse(args, "title text tags"), t = await tenant(), file = p[0];
    if (!file && !v.text) throw new Error("Pass a file, a URL or --text.");
    if (file && /^https?:\/\//i.test(file)) {
      const pg = await fetchPage(file), r = await upsertDocument(t.id, { title: v.title ?? pg.title, content: pg.content, tags: list(v.tags), source: "web", sourceRef: pg.url });
      console.log(`${STATUS[r.status]} ${short(r.id)}  ${v.title ?? pg.title}`); return;
    }
    const doc = file ? await loadFile(file) : parseMarkdown(v.text, v.title ?? v.text.slice(0, 60));
    if (!doc.content) throw new Error("No text found in the file (is it a scanned PDF?).");
    const r = await addDocument(t.id, { title: v.title ?? doc.title, content: doc.content, tags: list(v.tags), source: file ? "file" : "manual", sourceRef: file });
    console.log(`Added ${short(r.id)} (${plural(r.chunks, "chunk")}).`);
  },
  "kb import": async ({ args, tenant }) => {
    const { v, p } = parse(args, "tags");
    await importKnowledge(await tenant(), need(p, 0, "folder"), list(v.tags), Boolean(v.json));
  },
  "kb crawl": async ({ args, tenant }) => {
    const { v, p } = parse(args, "pages tags");
    await importKnowledge(await tenant(), need(p, 0, "url"), list(v.tags), Boolean(v.json), numOpt(v.pages, 1));
  },
  "kb refresh": async ({ args, tenant }) => {
    parse(args);
    const t = await tenant(), docs = await listDocuments(t.id, { source: "web" });
    if (!docs.length) return console.log("There are no web pages in the knowledge base.");
    const c = { created: 0, updated: 0, unchanged: 0, failed: 0 };
    for (const d of docs) {
      try {
        const r = await upsertDocument(t.id, { title: d.title, content: (await fetchPage(d.source_ref!)).content, source: "web", sourceRef: d.source_ref! });
        c[r.status]++; if (r.status !== "unchanged") console.log(`${short(d.id)}  updated  ${d.source_ref}`);
      } catch (e: any) { c.failed++; console.error(`${short(d.id)}  error  ${d.source_ref}: ${e.message ?? e}`); }
    }
    console.log(`${c.updated} updated, ${c.unchanged} unchanged, ${c.failed} failed.`);
  },
  "kb list": async ({ args, tenant }) => {
    const { v } = parse(args, "tag source");
    printList(Boolean(v.json), await listDocuments((await tenant()).id, { tag: v.tag, source: v.source }), "No documents yet.",
      (d) => `${short(d.id)}  v${d.version}  ${d.source.padEnd(6)} ${d.title}${d.active ? "" : " [disabled]"}  {${d.tags.join(",")}}`);
  },
  "kb show": async ({ args, tenant }) => {
    const { v, p } = parse(args), d = await getDocument((await tenant()).id, need(p, 0, "id"));
    print(Boolean(v.json), d, () => console.log(`# ${d.title}\n\n${d.content}\n\n— ${d.id} · v${d.version} · ${d.source} · {${d.tags.join(",")}}`));
  },
  "kb edit": async ({ args, tenant }) => {
    const { v, p } = parse(args, "title text file tags"), t = await tenant(), d = await getDocument(t.id, need(p, 0, "id"));
    let patch: { title?: string; content?: string; tags?: string[] } = { title: v.title, content: v.text ?? (v.file ? (await loadFile(v.file)).content : undefined), tags: list(v.tags) };
    if (!v.title && !v.text && !v.file && !v.tags) {
      const edited = parseMarkdown(editInEditor(`# ${d.title}\n\n${d.content}\n`), d.title);
      if (edited.title === d.title && edited.content === d.content) return console.log("No changes.");
      patch = { title: edited.title, content: edited.content };
    }
    const u = await updateDocument(t.id, d.id, patch);
    console.log(`Document ${short(u.id)} updated to v${u.version}.`);
  },
  "kb rm": async ({ args, tenant }) => {
    const { v, p } = parse(args, "y:yes?"), t = await tenant(), d = await getDocument(t.id, need(p, 0, "id"));
    if (!v.yes && !(await confirm(`Delete "${d.title}"?`))) return console.log("Cancelled.");
    await deleteDocument(t.id, d.id); console.log(`Deleted ${short(d.id)}.`);
  },
  "kb enable": async ({ args, tenant }) => { const d = await updateDocument((await tenant()).id, need(parse(args).p, 0, "id"), { active: true }); console.log(`${short(d.id)} enabled.`); },
  "kb disable": async ({ args, tenant }) => { const d = await updateDocument((await tenant()).id, need(parse(args).p, 0, "id"), { active: false }); console.log(`${short(d.id)} disabled.`); },
  "kb search": async ({ args, tenant }) => {
    const { v, p } = parse(args, "k:k"); if (!p.length) throw new Error("Missing required argument <query...>.");
    const hits = await search((await tenant()).id, p.join(" "), numOpt(v.k, 5));
    print(Boolean(v.json), hits, () => {
      if (!hits.length) return console.log("Nothing found.");
      hits.forEach((h, i) => console.log(`\n[${i + 1}] ${h.title}  (${short(h.document_id)}, score ${h.score.toFixed(4)})\n${h.content.slice(0, 300)}`));
    });
  },
  "kb export": async ({ args, tenant }) => {
    const folder = need(parse(args).p, 0, "folder"), rows = await listDocuments((await tenant()).id);
    mkdirSync(folder, { recursive: true });
    for (const d of rows) writeFileSync(join(folder, `${short(d.id)}-${slugify(d.title)}.md`), `# ${d.title}\n\n${d.content}\n`);
    console.log(`${plural(rows.length, "document")} exported to ${folder}.`);
  },
  // ---------------- tools ----------------
  "tool add": async ({ args, tenant }) => {
    const { v, p } = parse(args, "d:description url method param* header* bind* context? claim", ["description", "url"]);
    const method = String(v.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") throw new Error("The method must be GET or POST.");
    const parameters: ToolParam[] = (v.param ?? []).map(parseParam);
    for (const [pname, source] of (v.bind ?? []).map(parseBinding)) {
      const ex = parameters.find((x) => x.name === pname);
      if (ex) ex.from = source; else parameters.push({ name: pname, type: "string", description: pname, required: true, from: source });
    }
    const tl = await addTool((await tenant()).id, { name: need(p, 0, "name"), description: v.description, method, url: v.url, parameters, context: Boolean(v.context), claim: v.claim, headers: Object.fromEntries((v.header ?? []).map(parseHeader)) });
    console.log(`Tool ${tl.name} is ready. Try it with: replyline tool test ${tl.name}`);
  },
  "tool import": async ({ args, tenant }) => {
    const { v, p } = parse(args);
    await importTools(await tenant(), readJson(need(p, 0, "file")), Boolean(v.json));
  },
  "tool list": async ({ args, tenant }) => {
    const { v } = parse(args);
    printList(Boolean(v.json), (await listTools((await tenant()).id)).map(withMaskedHeaders), "No tools yet. Add one with: replyline tool add <name> -d ... --url ...",
      (x) => `${x.name.padEnd(24)} ${x.method.padEnd(4)} ${x.url}${x.context ? "  [context]" : ""}${x.active ? "" : "  [disabled]"}\n${" ".repeat(25)}${x.description}`);
  },
  "tool show": async ({ args, tenant }) => {
    const { v, p } = parse(args), x = await getTool((await tenant()).id, need(p, 0, "name")), safe = withMaskedHeaders(x);
    print(Boolean(v.json), safe, () => {
      console.log(`${x.name}  ${x.method} ${x.url}${x.context ? "  [context]" : ""}${x.active ? "" : "  [disabled]"}\n${x.description}`);
      for (const pr of x.parameters) console.log(`  - ${pr.name} (${pr.type}${pr.required ? "" : ", optional"}${pr.from ? `, from ${pr.from}` : ""}): ${pr.description}`);
      if (x.claim) console.log(`  Answers matching /${x.claim}/ are sent only if this tool ran.`);
      for (const [k, val] of Object.entries(safe.headers)) console.log(`  ${k}: ${val}`);
    });
  },
  "tool test": async ({ args, tenant }) => {
    const { v, p } = parse(args, "param*"), x = await getTool((await tenant()).id, need(p, 0, "name")), a: Record<string, unknown> = {};
    for (const kv of v.param ?? []) {
      const i = kv.indexOf("="); if (i < 1) throw new Error(`Use --param name=value (got "${kv}").`);
      const k = kv.slice(0, i), val = kv.slice(i + 1), type = x.parameters.find((pr) => pr.name === k)?.type;
      a[k] = type === "number" ? Number(val) : type === "boolean" ? val === "true" : val;
    }
    console.log(await runTool(x, a));
  },
  "tool enable": toggle(setToolActive, true),
  "tool disable": toggle(setToolActive, false),
  "tool rm": async ({ args, tenant }) => {
    const { v, p } = parse(args, "y:yes?"), t = await tenant(), name = need(p, 0, "name");
    await getTool(t.id, name);
    if (!v.yes && !(await confirm(`Delete the tool ${name}?`))) return console.log("Cancelled.");
    await deleteTool(t.id, name); console.log(`Deleted ${name}.`);
  },
  // ---------------- learning (FAQs) ----------------
  "faq pending": async ({ args, tenant }) => {
    const { v } = parse(args, "status");
    printList(Boolean(v.json), await listFaqs((await tenant()).id, v.status ?? "pending"), "No FAQs with that status.",
      (f) => `\n${short(f.id)}  [${f.status}]  conversation ${f.conversation_id ?? "-"}\nQ: ${f.question}\nA: ${f.answer}`);
  },
  "faq approve": async ({ args, tenant }) => {
    const { v, p } = parse(args, "question answer"), r = await approveFaq((await tenant()).id, need(p, 0, "id"), { question: v.question, answer: v.answer });
    console.log(`FAQ ${short(r.faqId)} approved and added as document ${short(r.documentId)}.`);
  },
  "faq reject": async ({ args, tenant }) => { const f = await rejectFaq((await tenant()).id, need(parse(args).p, 0, "id")); console.log(`FAQ ${short(f.id)} rejected.`); },
  "faq learn": async ({ args, tenant }) => {
    const { v, p } = parse(args, "from-chatwoot? url"), t = await tenant(), id = Number(need(p, 0, "conversation"));
    if (v["from-chatwoot"]) {
      const readHistory = await historyReader(t, v.url);
      for (const m of await readHistory(id)) {
        if (m.private || !m.content || ![0, 1].includes(m.message_type)) continue;
        await saveMessage(t.id, { conversationId: id, chatwootMessageId: m.id, role: m.message_type === 0 ? "customer" : m.sender?.type === "agent_bot" ? "bot" : "human", content: m.content, handled: true });
      }
    }
    const faqs = await withTenant(t, () => learnFromConversation(t.id, id));
    console.log(faqs.length ? `${plural(faqs.length, "FAQ")} proposed. Review them with: replyline faq pending` : "No reusable FAQ came out of it.");
  },
  "examples collect": async ({ args, tenant }) => {
    const { v } = parse(args, "chatwoot* dry-run? url"), t = await tenant();
    const ids = (v.chatwoot ?? []).map(Number) as number[];
    if (ids.length > 100 || ids.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error("Supply up to 100 positive conversation numbers.");
    if (v.url !== undefined && !ids.length) throw new Error("Pass --chatwoot <conversation> with --url.");
    const pairs = ids.length ? [] : await recentPairs(t.id);
    if (ids.length) {
      const readHistory = await historyReader(t, v.url);
      for (const id of new Set(ids)) pairs.push(...selectPairs(exampleTurns(id, await readHistory(id))));
    }
    const r = await queueExamples(t.id, ids.length ? "chatwoot" : "conversation", pairs, v["dry-run"]);
    print(v.json, r, () => console.log(`${r.new} new, ${r.duplicates} duplicates, ${r.queued} queued.`));
  },
  "examples import": async ({ args, tenant }) => {
    const { v, p } = parse(args, "dry-run?");
    const text = readFileSync(need(p, 0, "file"), "utf8");
    let data: unknown;
    try { data = JSON.parse(text); } catch { throw new Error("Invalid examples JSON. Supply an array of question and answer pairs."); }
    const r = await queueExamples((await tenant()).id, "import", data, v["dry-run"]);
    print(v.json, r, () => console.log(`${r.new} new, ${r.duplicates} duplicates, ${r.queued} queued.`));
  },
  "examples list": async ({ args, tenant }) => {
    const { v } = parse(args, "status search page"), page = Number(v.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) throw new Error("Use a positive page number up to 1000000.");
    const r = await listExamples((await tenant()).id, v.status ?? "pending", v.search, (page - 1) * 20);
    print(v.json, r, () => {
      for (const x of r.items) console.log(`${x.id}  ${x.status}  ${x.source}\n${x.question}\n${x.answer}\n`);
      if (r.more) console.log(`Next page: --page ${page + 1}`);
    });
  },
  "examples review": async ({ args, tenant }) => {
    const { v, p } = parse(args, "question answer checked?");
    const id = need(p, 0, "id"), action = need(p, 1, "training|evaluation|rejected");
    if (action !== "rejected" && !v.checked) throw new Error("Check accuracy, permission and privacy, then pass --checked.");
    await reviewExample((await tenant()).id, id, action, { question: v.question, answer: v.answer }, "cli");
    print(v.json, { id, status: action }, () => console.log(`Example marked as ${action}.`));
  },
  "examples export": async ({ args, tenant }) => {
    const { v, p } = parse(args, "o:out");
    const rows = await exportExamples((await tenant()).id, need(p, 0, "training|evaluation"));
    const contents = JSON.stringify(rows, null, 2) + "\n";
    if (v.out) writeFileSync(v.out, contents, { mode: 0o600, flag: "wx" });
    else process.stdout.write(contents);
  },
  "feedback import": async ({ args, tenant }) => {
    const { v, p } = parse(args, "dry-run?");
    const raw = readFileSync(need(p, 0, "file"), "utf8").replace(/^\uFEFF/, "");
    let data: unknown;
    try { data = JSON.parse(raw); } catch { throw new Error("Invalid comparisons JSON."); }
    const r = await importComparisons((await tenant()).id, data, v["dry-run"]);
    print(v.json, r, () => console.log(`${r.new} new, ${r.duplicates} duplicates, ${r.queued} queued.`));
  },
  "feedback export": async ({ args, tenant }) => {
    const { v, p } = parse(args, "o:out round prompts?");
    const source = need(p, 0, "drafts|bot|comparisons|approved");
    if (source !== "drafts" && source !== "bot" && source !== "comparisons" && source !== "approved") throw new Error("Choose drafts, bot, comparisons or approved.");
    if (!v.out) throw new Error("Choose a new private file with -o <file>.");
    const t = await tenant();
    if ((source === "bot" || source === "drafts") && t.settings.review_replies !== true) throw new Error("Enable bot reply review for this tenant first.");
    const rows = source === "approved" ? await approvedReviews(t.id,v.round ?? "") : await exportFeedback(t.id, source, { prompts: v.prompts });
    writeFileSync(v.out, JSON.stringify(rows, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    print(v.json, { reviews: rows.length }, () => console.log(`${rows.length} reviews written. Check permission and remove personal data before reuse.`));
  },
  // ---------------- evals ----------------
  "eval add": async ({ args, tenant }) => {
    const { v, p } = parse(args, "expect must-include avoid source"), expect = v.expect ?? "answer";
    if (expect !== "answer" && expect !== "handoff") throw new Error('--expect must be "answer" or "handoff".');
    const c = await addCase((await tenant()).id, { question: need(p, 0, "question"), expect, mustInclude: list(v["must-include"]), mustNotInclude: list(v.avoid), expectedSource: v.source });
    console.log(`Eval ${short(c.id)} added.`);
  },
  "eval import": async ({ args, tenant }) => {
    const t = await tenant(), cases = parseCasesFile(readFileSync(need(parse(args).p, 0, "file"), "utf8"));
    for (const c of cases) await addCase(t.id, c);
    console.log(`${plural(cases.length, "eval")} added.`);
  },
  "eval export": async ({ args, tenant }) => {
    const file = need(parse(args).p, 0, "file"), cases = await listCases((await tenant()).id);
    writeFileSync(file, `${JSON.stringify(cases.map(caseToFile), null, 2)}\n`);
    console.log(`${plural(cases.length, "eval")} exported to ${file}.`);
  },
  "eval list": async ({ args, tenant }) => {
    const { v } = parse(args);
    printList(Boolean(v.json), await listCases((await tenant()).id), 'No evals yet. Add one with: replyline eval add "<question>" --must-include ...',
      (c) => `${short(c.id)}  ${c.question}  ${c.expect === "handoff" ? "→ handoff" : `→ answer${c.must_include.length ? ` with ${c.must_include.join(", ")}` : ""}`}${c.expected_source ? `  (source: ${c.expected_source})` : ""}`);
  },
  "eval rm": async ({ args, tenant }) => { const c = await deleteCase((await tenant()).id, need(parse(args).p, 0, "id")); console.log(`Eval ${short(c.id)} deleted.`); },
  "eval run": async ({ args, tenant }) => {
    const { v } = parse(args, "min");
    const r = await runEvals(await tenant(), v.json ? undefined : (x) => console.log(`${x.passed ? "✓" : "✗"} ${x.question}${x.passed ? "" : `\n    ${x.failures.join("; ")}\n    answer: ${(x.reason ?? x.reply).slice(0, 200)}`}`));
    print(Boolean(v.json), r, () => console.log(`\n${r.passed} of ${r.total} pass (${pct(r.passed / r.total)}) with ${r.model}.`));
    const min = numOpt(v.min);
    if (min !== undefined && r.passed / r.total < min) { console.error(`Below the minimum of ${pct(min)}.`); process.exitCode = 1; }
  },
  "eval history": async ({ args, tenant }) => {
    const { v } = parse(args, "n:n");
    printList(Boolean(v.json), await listRuns((await tenant()).id, numOpt(v.n, 10)), "No eval runs yet.",
      (r) => `${new Date(r.created_at).toISOString().slice(0, 16).replace("T", " ")}  ${String(r.passed).padStart(3)}/${r.total}  ${pct(r.passed / r.total).padStart(4)}  ${r.model}`);
  },
  // ---------------- flows ----------------
  "flow schema": async ({ args }) => { const { v } = parse(args, "o:out"); writeOrLog(v.out, JSON.stringify(flowJsonSchema(), null, 2), `Schema written to ${v.out}.`); },
  "flow validate": async ({ args, tenant }) => {
    const { v, p } = parse(args, "offline?"), file = need(p, 0, "file");
    const tools = v.offline ? undefined : (await listTools((await tenant()).id)).map((t) => t.name);
    const r = checkFlow(readJson(file), { tools });
    print(Boolean(v.json), { valid: !r.errors.length, errors: r.errors, warnings: r.warnings }, () => {
      for (const e of r.errors) console.log(`error    ${e}`);
      for (const w of r.warnings) console.log(`warning  ${w}`);
      console.log(r.errors.length ? `${file} is not valid.` : `${file} is valid.`);
    });
    if (r.errors.length) process.exitCode = 1;
  },
  "flow import": async ({ args, tenant }) => {
    const { v, p } = parse(args, "entry?"); if (!p.length) throw new Error("Missing required argument <files...>.");
    const t = await tenant(), tools = (await listTools(t.id)).map((x) => x.name), out: { flow: string; version: number; warnings: string[] }[] = [];
    for (const file of p) {
      const r = checkFlow(readJson(file), { tools });
      if (!r.flow) throw new Error(`${file}:\n  ${r.errors.join("\n  ")}`);
      const saved = await saveFlow(t.id, r.flow);
      out.push({ flow: saved.flow_id, version: saved.version, warnings: r.warnings });
    }
    if (v.entry) await updateSettings(t.slug, { entry_flow: out.at(-1)!.flow });
    print(Boolean(v.json), out, () => {
      for (const x of out) { console.log(`${x.flow}  version ${x.version}`); for (const w of x.warnings) console.log(`  warning  ${w}`); }
      if (v.entry) console.log(`New conversations start with "${out.at(-1)!.flow}".`);
    });
  },
  "flow list": async ({ args, tenant }) => {
    const { v } = parse(args), t = await tenant(), rows = await listFlows(t.id), entry = t.settings?.entry_flow;
    printList(Boolean(v.json), rows, "No flows yet. Start from examples/flows/support.json: replyline flow import <file> --entry",
      (r) => `${r.flow_id.padEnd(20)} v${r.version}  ${Object.keys(r.definition.nodes).length} nodes${r.flow_id === entry ? "  [entry]" : ""}${r.active ? "" : "  [disabled]"}  ${r.definition.name ?? ""}`,
      rows.map((r) => ({ id: r.flow_id, name: r.definition.name, active: r.active, version: r.version, entry: r.flow_id === entry, nodes: Object.keys(r.definition.nodes).length })));
  },
  "flow show": async ({ args, tenant }) => {
    const { v, p } = parse(args, "o:out");
    writeOrLog(v.out, JSON.stringify((await getFlow((await tenant()).id, need(p, 0, "id"))).definition, null, 2), `Saved to ${v.out}.`);
  },
  "flow enable": toggle(setFlowActive, true),
  "flow disable": toggle(setFlowActive, false),
  "flow entry": async ({ args, tenant }) => {
    const id = parse(args).p[0], t = await tenant();
    if (id) await getFlow(t.id, id);
    await updateSettings(t.slug, { entry_flow: id ?? null });
    console.log(id ? `New conversations start with "${id}".` : "No entry flow: the AI agent answers new conversations.");
  },
  "flow rm": async ({ args, tenant }) => {
    const { v, p } = parse(args, "y:yes?"), t = await tenant(), id = need(p, 0, "id");
    await getFlow(t.id, id);
    if (!v.yes && !(await confirm(`Delete the flow ${id}?`))) return console.log("Cancelled.");
    await deleteFlow(t.id, id);
    if (t.settings?.entry_flow === id) await updateSettings(t.slug, { entry_flow: null });
    console.log(`Deleted ${id}.`);
  },
  "flow test": async ({ args, tenant }) => {
    const { v, p } = parse(args, "say* buttons? live-tools? name"), idOrFile = need(p, 0, "idOrFile");
    let flow: Flow, t: Tenant | undefined;
    if (idOrFile.endsWith(".json")) {
      const r = checkFlow(readJson(idOrFile)); if (!r.flow) throw new Error(r.errors.join("\n"));
      flow = r.flow; if (v["live-tools"]) t = await tenant();
    } else { t = await tenant(); flow = (await getFlow(t.id, idOrFile)).definition; }
    const deps = { buttons: Boolean(v.buttons), classify: classifyOption, runTool: async (n: string, a: Record<string, string>) => v["live-tools"] && t ? runTool(await getTool(t.id, n), a) : JSON.stringify({ stub: true, tool: n, args: a }) };
    const ctx = { conversation: { id: 0, channel: v.buttons ? "Channel::Whatsapp" : "api" }, contact: { name: v.name ?? "Alex" } };
    let session: Session | null = null;
    const transcript: { say: string; step: FlowStep }[] = [];
    const turn = async (say: string) => {
      const step = await stepFlow(flow, session, say, ctx, deps);
      session = step.session; transcript.push({ say, step });
      if (!v.json) {
        const stubbed = v["live-tools"] ? [] : step.trace.filter((n) => flow.nodes[n]?.type === "tool").map((n) => (flow.nodes[n] as any).tool);
        console.log(`you> ${say}\n${describeStep(step)}${stubbed.length ? `\n     (${stubbed.join(", ")} returned a stub; add --live-tools to call the real API)` : ""}\n`);
      }
      return step.next.kind === "handoff" || step.next.kind === "end";
    };
    if (v.say?.length) { for (const s of v.say) if (await turn(s)) break; if (v.json) console.log(JSON.stringify(transcript.map((x) => ({ say: x.say, ...x.step })), null, 2)); }
    else await interactiveLoop(`Testing "${flow.id}". Type as the customer; an empty line ends.`, turn);
  },
  // ---------------- Chatwoot ----------------
  "chatwoot connect": async ({ args }) => {
    const { v, p } = parse(args, "url account inboxes base-url name status-webhook? observe? allow-local?", ["url"]);
    const slug = need(p, 0, "slug"), account = Number(v.account), botName = v.name ?? "Replyline";
    if (!Number.isSafeInteger(account) || account < 1) throw new Error("Pass --account <id>. Find the number in your Chatwoot URL after /app/accounts/<id>.");
    const url = serverUrl(v.url, "--url");
    const b = await checkPublicUrl(baseUrl(v["base-url"]), Boolean(v["allow-local"]));
    const t = await getTenant(slug), admin = new ChatwootAdmin(url, account, await adminToken());
    const hook = `${b}/webhooks/chatwoot/${t.slug}?secret=${t.webhook_secret}`;
    // A bot on the inbox would start its conversations as Pending. Observing only listens through an account webhook.
    if (v.observe && t.chatwoot_bot_token) throw new Error(`"${slug}" already answers in Chatwoot. Create another tenant to observe.`);
    const { inboxes, wanted, all } = await chooseInboxes(admin, v.inboxes, Boolean(v.json));
    if (v.observe) {
      // Settings first: no event may arrive before Replyline knows that it only observes and which inboxes to read.
      await updateTenant(slug, { chatwoot_url: url, chatwoot_account_id: account });
      await updateSettings(slug, { observe: true, review_replies: true, inboxes: all ? null : wanted });
      const ex = (await admin.webhooks()).find((w) => w.url.startsWith(`${b}/webhooks/chatwoot/${t.slug}?`)), events = ["message_created"];
      const saved = ex ? await admin.updateWebhook(ex.id, hook, events) : await admin.createWebhook(hook, events);
      const secret = saved?.payload?.webhook?.secret ?? saved?.secret ?? null;
      await updateTenant(slug, { chatwoot_hmac_secret: secret });
      const names = wanted.map((id) => inboxes.find((i) => i.id === id)!).map((i) => ({ id: i.id, name: i.name, channel: i.channel_type }));
      return print(Boolean(v.json), { observing: true, inboxes: names, signed_webhooks: Boolean(secret), webhook: ex ? "updated" : "created" }, () =>
        console.log(`Observing ${names.map((i) => i.name).join(", ")}. Each customer message gets a draft in Feedback. Replyline sends nothing.`));
    }
    const bots = await admin.agentBots();
    let bot: any = bots.find((x) => x.outgoing_url?.startsWith(`${b}/webhooks/chatwoot/${t.slug}?`)) ?? bots.find((x) => x.name === botName && x.outgoing_url?.includes(`/webhooks/chatwoot/${t.slug}`));
    bot = bot ? await admin.updateAgentBot(bot.id, { outgoing_url: hook, name: botName }) : await admin.createAgentBot(botName, "Replyline: AI agent and menu flows", hook);
    const full: any = bot.access_token ? bot : await admin.agentBot(bot.id);
    if (!full.access_token) throw new Error("Chatwoot did not return the bot's access token: the token must belong to an account administrator.");
    for (const id of wanted) await admin.setInboxBot(id, bot.id);
    let webhook: string | undefined;
    if (v["status-webhook"]) {
      const ex = (await admin.webhooks()).find((w) => w.url.includes(`/webhooks/chatwoot/${t.slug}`));
      if (ex) await admin.updateWebhook(ex.id, hook, ["conversation_status_changed"]); else await admin.createWebhook(hook, ["conversation_status_changed"]);
      webhook = ex ? "updated" : "created";
    }
    await updateTenant(slug, { chatwoot_url: url, chatwoot_account_id: account, chatwoot_bot_token: full.access_token, chatwoot_hmac_secret: full.secret ?? null });
    await updateSettings(slug, { inboxes: all ? null : wanted });
    const result = {
      bot: { id: bot.id, name: bot.name },
      inboxes: wanted.map((id) => inboxes.find((i) => i.id === id)!).map((i) => ({ id: i.id, name: i.name, channel: i.channel_type })),
      signed_webhooks: Boolean(full.secret), status_webhook: webhook ?? null,
    };
    print(Boolean(v.json), result, () => {
      console.log(`Bot "${bot.name}" (${bot.id}) is on ${result.inboxes.length} inbox(es): ${result.inboxes.map((i) => i.name).join(", ")}.`);
      console.log(full.secret ? "Webhooks are signed: Replyline checks every call." : "This Chatwoot does not sign webhooks (older than 4.13): the secret in the URL protects them.");
      if (webhook) console.log(`Status webhook ${webhook}.`);
      console.log("Conversations in Pending status go to the bot; when it hands off, they move to Open.");
    });
  },
  "chatwoot status": async ({ args }) => {
    if (args.includes("--help") || args.includes("-h")) console.log(statusHelp);
    const { v, p } = parse(args), slug = need(p, 0, "slug"), t = await getTenant(slug);
    if (!t.chatwoot_url || !t.chatwoot_account_id) throw new Error(`Tenant "${slug}" is not connected. Run: replyline chatwoot connect ${slug} --url ... --account ...`);
    const rows = await inboxStatus(t, adminToken);
    print(Boolean(v.json), { signed_webhooks: Boolean(t.chatwoot_hmac_secret), inboxes: rows }, () => {
      for (const r of rows) console.log(`${String(r.id).padStart(5)}  ${r.name.padEnd(28)} ${r.channel.padEnd(24)} ${r.bot ?? "(no bot)"}`);
      console.log(t.chatwoot_hmac_secret ? "\nWebhooks are signed." : "\nWebhooks are not signed (Chatwoot older than 4.13, or not connected with `chatwoot connect`).");
    });
  },
  metrics: async ({ args, tenant }) => {
    const { v } = parse(args, "days"), m = await getMetrics((await tenant()).id, numOpt(v.days, 30));
    print(Boolean(v.json), m, () => {
      console.log(`Last ${m.days} days\n\nConversations handled      ${m.conversations}\nResolved without a human   ${pct(m.resolutionRate)} (${m.withoutHuman})\nBot answers                ${m.answers}\nHanded to a human          ${m.handoffs}`);
      const sec = (title: string, lines: string[]) => { if (lines.length) console.log(`\n${title}\n${lines.join("\n")}`); };
      sec("Handoff reasons", m.handoffReasons.map((r) => `  ${String(r.count).padStart(4)}  ${CATEGORY_LABELS[r.category] ?? r.category}`));
      sec("Unanswered questions (add them to the knowledge base)", m.unanswered.map((u) => `  ${String(u.count).padStart(4)}  ${u.question}`));
      sec("Most used documents", m.topDocuments.map((d) => `  ${String(d.count).padStart(4)}  ${d.title}`));
      sec("Tools", m.tools.map((x) => `  ${String(x.count).padStart(4)}  ${x.name}`));
      sec("Images and voice notes", m.media.map((x) => `  ${x.kind.padEnd(6)} ${x.ok} read, ${x.failed} failed`));
    });
  },
  ask: async ({ args, tenant }) => {
    const { v, p } = parse(args); if (!p.length) throw new Error("Missing required argument <text...>.");
    const r = await answer(await tenant(), [], p.join(" "));
    print(Boolean(v.json), r, () => {
      console.log(r.kind === "handoff" ? `→ Would hand off to a human (${r.category}: ${r.reason})\n${r.text}` : r.text);
      if (r.tools.length) console.log(`\nTools: ${r.tools.map((x) => `${x.name}(${JSON.stringify(x.input)})`).join("; ")}`);
      if (r.sources.length) console.log(`\nSources: ${r.sources.map((s) => `${s.title} (${short(s.document_id)})`).join("; ")}`);
    });
  },
  chat: async ({ args, tenant }) => {
    const { v } = parse(args, "say* conversation"), t = await tenant();
    if (t.settings.observe === true) throw new Error("This tenant only observes. Try a message with: replyline ask \"<text>\"");
    const conv = v.conversation ?? `cli-${Date.now()}`, results: unknown[] = [];
    const send = async (text: string) => {
      const r = await handleApiMessage(t, { conversation_id: conv, message: { text }, buttons: false });
      results.push({ say: text, ...r });
      if (!v.json) {
        for (const x of r.replies) console.log(`bot> ${x.text.replace(/\n/g, "\n     ")}`);
        if ("handoff" in r && r.handoff) console.log(`     → handed to a person (${r.handoff.category}): ${r.handoff.reason}`);
        for (const a of r.actions) console.log(`     (${a.type}: ${JSON.stringify({ ...a, type: undefined })})`);
        if (r.status !== "bot") console.log(`     [conversation is now: ${r.status}]`);
      }
      return r.status !== "bot";
    };
    if (v.say?.length) { for (const s of v.say) { if (!v.json) console.log(`you> ${s}`); await send(s); } if (v.json) console.log(JSON.stringify(results, null, 2)); }
    else await interactiveLoop(`Chatting with ${t.name} as conversation ${conv}. An empty line ends.`, send);
  },
  // ---------------- config as code & budget ----------------
  "config export": async ({ args, tenant }) => {
    const { v, p } = parse(args, "knowledge?");
    const { exportConfig } = await import("../core/config-io.js");
    const data = await exportConfig(await tenant(), { knowledge: Boolean(v.knowledge) }), text = `${JSON.stringify(data, null, 2)}\n`;
    if (!p[0]) return void process.stdout.write(text);
    writeFileSync(p[0], text);
    const vars = data.tools.flatMap((t) => Object.values(t.headers));
    console.log(`Saved ${p[0]}: ${data.tools.length} tools, ${data.flows.length} flows, ${data.evals.length} evals${data.knowledge ? `, ${data.knowledge.length} documents` : ""}.`);
    if (vars.length) console.log(`Tool keys are not in the file. Applying it on a new server reads them from: ${vars.join(", ")}`);
  },
  "config apply": async ({ args, target }) => {
    const { v, p } = parse(args, "dry-run? prune? y:yes? v:verbose?");
    const { applyConfig, planConfig } = await import("../core/config-io.js");
    // Only an explicit --tenant retargets a file; REPLYLINE_TENANT must not silently apply it elsewhere.
    const input = readJson(need(p, 0, "file")), opts = { slug: target, prune: Boolean(v.prune) };
    const printPlan = (plan: Awaited<ReturnType<typeof applyConfig>>) => {
      const MARK = { create: "+", update: "~", delete: "-", unchanged: " " } as const;
      console.log(`Tenant ${plan.tenant}${plan.creates_tenant ? " (new)" : ""}`);
      for (const c of plan.changes) {
        if (c.action === "unchanged" && !v.verbose) continue;
        console.log(`  ${MARK[c.action]} ${c.kind.padEnd(8)} ${c.kind === "document" ? c.detail ?? c.name : c.name}${c.kind !== "document" && c.detail ? `  (${c.detail})` : ""}`);
      }
      const s = plan.summary;
      console.log(`\n${s.create} to create, ${s.update} to update, ${s.delete} to delete, ${s.unchanged} unchanged.`);
      for (const w of plan.warnings) console.log(`warning: ${w}`);
      for (const e of plan.errors) console.log(`error: ${e}`);
    };
    const { plan } = await planConfig(input, opts), changes = plan.summary.create + plan.summary.update + plan.summary.delete;
    if (plan.errors.length || v["dry-run"] || changes === 0) {
      print(Boolean(v.json), { applied: false, ...plan }, () => { printPlan(plan); if (!plan.errors.length) console.log(changes ? "Dry run: nothing was changed." : "Nothing to do."); });
      if (plan.errors.length) process.exitCode = 1;
      return;
    }
    if (plan.summary.delete && !v.yes) {
      if (!process.stdin.isTTY) throw new Error(`The plan deletes ${plan.summary.delete} items; run again with --yes to confirm.`);
      printPlan(plan);
      if (!(await confirm(`Delete ${plan.summary.delete} items?`))) return console.log("Cancelled.");
    }
    const done = await applyConfig(input, opts);
    if (done.errors.length) process.exitCode = 1;
    print(Boolean(v.json), { applied: !done.errors.length, ...done }, () => { printPlan(done); if (!done.errors.length) console.log(`Applied to ${done.tenant}.`); });
  },
  "config schema": async ({ args }) => {
    const { v } = parse(args, "o:out"), { configJsonSchema } = await import("../core/config-io.js");
    const text = `${JSON.stringify(configJsonSchema(), null, 2)}\n`;
    if (v.out) writeFileSync(v.out, text); else process.stdout.write(text);
  },
  budget: async ({ args, tenant }) => {
    const { v, p } = parse(args, "monthly-usd monthly-tokens warn-at input-price output-price embedding-price transcription-price off?");
    const usd = (n: number) => `USD ${n.toFixed(n < 1 ? 4 : 2)}`;
    let t = p[0] ? await getTenant(p[0]) : await tenant();
    const nums: [keyof Budget, number | undefined][] = [
      ["monthly_usd", numOpt(v["monthly-usd"])], ["monthly_tokens", numOpt(v["monthly-tokens"])], ["warn_at", numOpt(v["warn-at"])],
      ["input_usd_per_mtok", numOpt(v["input-price"])], ["output_usd_per_mtok", numOpt(v["output-price"])], ["embedding_usd_per_mtok", numOpt(v["embedding-price"])],
      ["transcription_usd_per_minute", numOpt(v["transcription-price"])],
    ];
    for (const [k, val] of nums) if (val !== undefined && !(Number.isFinite(val) && val >= 0)) throw new Error(`${k}: use a number of 0 or more.`);
    if (nums[2][1] !== undefined && nums[2][1] > 1) throw new Error("--warn-at is a fraction between 0 and 1, e.g. 0.8.");
    if (v.off || nums.some(([, val]) => val !== undefined)) {
      const next: Budget = v.off ? {} : { ...budgetOf(t) };
      if (!v.off) for (const [k, val] of nums) if (val !== undefined) (next as any)[k] = val === 0 && k.startsWith("monthly") ? undefined : val;
      const clean = Object.fromEntries(Object.entries(next).filter(([, val]) => val !== undefined));
      if (clean.monthly_usd && !pricesOf(clean).input && !pricesOf(clean).output) {
        throw new Error("A budget in dollars needs model prices: pass --input-price and --output-price (USD per million tokens) or set LLM_PRICE_INPUT and LLM_PRICE_OUTPUT.");
      }
      t = await updateSettings(t.slug, { budget: Object.keys(clean).length ? clean : null });
    }
    const b = budgetOf(t), u = await monthUsage(t.id), data = { tenant: t.slug, budget: b, prices: pricesOf(b), month: u, share: budgetShare(b, u), exceeded: overBudget(b, u) };
    print(Boolean(v.json), data, () => {
      console.log(`Tenant ${t.slug}\nBudget      ${hasLimit(b) ? [b.monthly_usd && `USD ${b.monthly_usd}`, b.monthly_tokens && `${b.monthly_tokens} tokens`].filter(Boolean).join(" and ") + " per month" : "none (usage is recorded)"}`);
      console.log(`This month  ${usd(u.usd)}, ${u.tokens} tokens${voice(u)} in ${u.calls} calls${hasLimit(b) ? ` (${Math.round(data.share * 100)}%)` : ""}`);
      if (data.exceeded) console.log(`Used up     ${data.exceeded}: the AI agent hands conversations to people until next month.`);
      console.log(`Prices      input ${data.prices.input}, output ${data.prices.output}, embeddings ${data.prices.embedding} USD per million tokens; voice notes ${data.prices.transcription} USD per minute`);
    });
  },
  usage: async ({ args, tenant }) => {
    const { v } = parse(args, "days"), usd = (n: number) => `USD ${n.toFixed(n < 1 ? 4 : 2)}`, t = await tenant();
    const [days, month] = await Promise.all([dailyUsage(t.id, numOpt(v.days, 31)), monthUsage(t.id)]);
    print(Boolean(v.json), { tenant: t.slug, month, days }, () => {
      if (!days.length) return console.log("No AI usage recorded yet.");
      console.log("day          calls    input   output  embed   voice      cost");
      for (const d of days) console.log(`${d.day}  ${String(d.calls).padStart(6)} ${String(d.input_tokens).padStart(8)} ${String(d.output_tokens).padStart(8)} ${String(d.embedding_tokens).padStart(6)} ${minutes(d.audio_seconds).padStart(7)}  ${usd(d.usd).padStart(10)}`);
      console.log(`\nThis month: ${usd(month.usd)}, ${month.tokens} tokens${voice(month)} in ${month.calls} calls.`);
    });
  },
};

/** Audio length as m:ss. */
const minutes = (s: number) => { const n = Math.round(s); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`; };
const voice = (u: { audio_seconds: number }) => (u.audio_seconds ? ` and ${minutes(u.audio_seconds)} min of voice notes` : "");

export async function runCli(argv: string[], globalTenant?: string) {
  const [group, sub, ...rest] = argv;
  const subNorm = sub === "ls" ? "list" : sub;
  const wantsJson = argv.includes("--json");
  try {
    const top = COMMANDS[group];
    const nested = subNorm ? COMMANDS[`${group} ${subNorm}`] : undefined;
    if (top) await top({ args: argv.slice(1), tenant: () => resolveTenant(globalTenant), target: globalTenant });
    else if (nested) await nested({ args: rest, tenant: () => resolveTenant(globalTenant), target: globalTenant });
    else {
      const subs = Object.keys(COMMANDS).filter((k) => k.startsWith(`${group} `)).map((k) => k.slice(group.length + 1));
      if (subs.length && (!sub || sub === "-h" || sub === "--help")) console.log(`Usage: replyline ${group} <${subs.join(" | ")}> [options]`);
      else throw new Error(`Unknown command "${[group, sub].filter(Boolean).join(" ")}". Run \`replyline --help\`.`);
    }
  } catch (e: any) {
    // With --json, errors are JSON too, so scripts and AI assistants can read them.
    if (wantsJson) console.error(JSON.stringify({ error: { message: cliError(e) } }));
    else console.error(`Error: ${cliError(e)}`);
    process.exitCode = 1;
  } finally {
    await closeDb().catch(() => {});
  }
}
