import { readdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "../core/config.js";
import { query } from "../core/db.js";
import { checkModels, isModelOutage, isModelRefusal } from "../core/llm.js";
import { currentPrivateKey, hasKey } from "../core/secrets.js";
import { getTenant } from "../core/tenants.js";
import { botInboxes, checkPublicUrl } from "./chatwoot.js";
import { cliError, dbFix } from "./database.js";

type Check = { name: string; ok: boolean; detail: string; fix: string };

export async function doctor(json: boolean) {
  const checks: Check[] = [];
  const check = (name: string, detail: string, fix = "") => checks.push({ name, ok: !fix, detail, fix });
  check("Node", process.version);

  const db = await query("SELECT 1").then(() => true, () => false);
  check("DATABASE_URL", db ? "Postgres is reachable." : "Cannot connect to Postgres.", db ? "" : dbFix);
  let tenants: { slug: string; chatwoot: boolean }[] = [];
  if (db) {
    const { rows: [vector] } = await query("SELECT extversion FROM pg_extension WHERE extname='vector'");
    check("pgvector", vector?.extversion ?? "Extension missing.", vector ? "" : "Install pgvector on the server and run CREATE EXTENSION IF NOT EXISTS vector in this database.");
    const files = readdirSync(join(import.meta.dirname, "..", "..", "migrations")).filter((name) => name.endsWith(".sql"));
    try {
      const { rows } = await query("SELECT name FROM schema_migrations");
      const pending = files.filter((file) => !rows.some((row) => row.name === file));
      tenants = (await query("SELECT slug, (chatwoot_url IS NOT NULL OR chatwoot_account_id IS NOT NULL OR chatwoot_bot_token IS NOT NULL) AS chatwoot FROM tenants ORDER BY slug")).rows;
      check("Migrations", pending.length ? `Pending: ${pending.join(", ")}` : `All ${files.length} applied.`, pending.length ? "Run replyline db migrate." : "");
    } catch (e) {
      check("Migrations", cliError(e), "Run replyline db migrate.");
    }
  } else {
    for (const name of ["pgvector", "Migrations"]) check(name, "Cannot check until Postgres is reachable.", dbFix);
  }

  const restore = "Restore this database's original REPLYLINE_SECRET_KEY in .env. For a new database run replyline init.";
  let keyOk = false;
  try {
    currentPrivateKey();
    if (tenants.length) await getTenant(tenants[0].slug);
    keyOk = true;
    check("REPLYLINE_SECRET_KEY", "Encryption key loaded.");
  } catch {
    check("REPLYLINE_SECRET_KEY", hasKey() ? "Invalid key or cannot decrypt stored secrets." : "Missing encryption key.", restore);
  }

  const required = new Set<string>();
  for (const [name, provider, options] of [
    ["LLM_PROVIDER", config.llmProvider, ["openai", "anthropic", "cloudflare", "fake"]],
    ["EMBEDDING_PROVIDER", config.embeddingProvider, ["openai", "cloudflare", "fake"]],
    ["TRANSCRIPTION_PROVIDER", config.transcriptionProvider, ["openai", "cloudflare", "cohere", "fake", "off"]],
  ] as const) {
    if (!options.some((option) => option === provider)) {
      check(name, "Unknown provider.", `Set ${name} in .env to one of: ${options.join(", ")}.`);
    } else {
      check(name, provider);
      if (provider === "openai" || provider === "anthropic" || provider === "cohere") required.add(`${provider.toUpperCase()}_API_KEY`);
      if (provider === "cloudflare") for (const key of ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]) required.add(key);
    }
  }
  let ready = true;
  for (const name of required) {
    const present = Boolean(process.env[name]?.trim());
    check(name, present ? "Configured." : "Missing model key.", present ? "" : `Set ${name} in .env for the configured provider.`);
    ready &&= present;
  }
  if (ready) for (const { setting, model, error } of await checkModels()) {
    check(setting, error ? `${model}: ${cliError(error)}` : `${model} answered.`, !error ? ""
      : isModelRefusal(error) ? `Check the credit, the key's permissions and that ${setting} still exists at the provider.`
      : isModelOutage(error) ? "The provider is busy or down. Run replyline doctor again in a few minutes."
      : `Check ${setting} and its settings in .env.`);
  }

  const connected = tenants.filter((t) => t.chatwoot);
  try {
    if (!config.publicUrl) throw new Error("Missing PUBLIC_URL.");
    check("PUBLIC_URL", await checkPublicUrl(config.publicUrl, !connected.length));
  } catch (e) {
    check("PUBLIC_URL", cliError(e), `Set PUBLIC_URL=${connected.length ? "https://bot.example.com (your public Replyline address)" : "http://localhost:" + config.port} in .env.`);
  }
  for (const { slug } of connected) {
    const name = `Chatwoot (${slug})`;
    if (!keyOk) { check(name, "Cannot read the bot token.", restore); continue; }
    try {
      const result = await botInboxes(await getTenant(slug));
      check(name, result ? "Bot token can list inboxes." : "Bot token recognized. Inbox listing is restricted to users.");
    } catch (e) {
      check(name, cliError(e), `Check the URL and account, then run replyline chatwoot connect ${slug} --url https://chat.example.com --account <id> --inboxes <ids> with your Chatwoot values.`);
    }
  }

  if (json) console.log(JSON.stringify({ checks }));
  else for (const c of checks) console.log(`${c.ok ? "ok" : "FAIL"}  ${c.name}: ${c.detail}${c.fix ? "\n      " + c.fix : ""}`);
  if (checks.some((c) => !c.ok)) process.exitCode = 1;
}
