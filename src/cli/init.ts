import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../core/config.js";
import { query } from "../core/db.js";
import { loadFile } from "../core/ingest.js";
import { currentPrivateKey, generateKey, hasKey } from "../core/secrets.js";
import { getTenant, rotateApiKey } from "../core/tenants.js";
import { migrateWhenReady } from "./database.js";
import { toolInput } from "./imports.js";

const examples = join(import.meta.dirname, "..", "..", "examples");
const readExample = (name: string) => readFileSync(join(examples, name), "utf8");

export function apiRequest(url: string, slug: string, key: string) {
  const body = { conversation_id: "user-42", message: { id: "m1", text: "Hi!" }, contact: { name: "Ana" } };
  return `curl -X POST ${url}/v1/tenants/${slug}/messages -H "Authorization: Bearer ${key}" -H "Content-Type: application/json" -d '${JSON.stringify(body)}'`;
}

async function seed(slug: string) {
  const { applyConfig } = await import("../core/config-io.js");
  const tools = JSON.parse(readExample("tools.json")).map(toolInput);
  const definition = JSON.parse(readExample("flows/support.json"));
  const doc = await loadFile(join(examples, "knowledge", "hours.md"));
  // No external requests or charges during setup, even when the shell has real provider keys.
  config.embeddingProvider = "fake";
  const plan = await applyConfig({
    replyline: 1,
    tenant: { slug, name: "My Shop", search_language: "english", system_prompt: readExample("instructions.md"), settings: { entry_flow: definition.id } },
    tools, flows: [{ definition }],
    knowledge: [{ ...doc, source: "file", source_ref: join("examples", "knowledge", "hours.md") }],
  });
  if (plan.errors.length) throw new Error(plan.errors.join("\n"));
}

export async function init(json: boolean, target?: string) {
  const slug = target || config.defaultTenant || "my-shop";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) throw new Error("Use a lowercase tenant slug such as my-shop.");
  const createdEnv = !existsSync(".env");
  const defaults: Record<string, string> = {
    DATABASE_URL: config.databaseUrl, PORT: String(config.port), PUBLIC_URL: `http://localhost:${config.port}`,
    LLM_PROVIDER: "fake", EMBEDDING_PROVIDER: "fake", TRANSCRIPTION_PROVIDER: "fake", REPLYLINE_TENANT: slug,
  };
  // Keep credentials supplied by the environment there. Never copy them into a project file.
  const missing = Object.entries(defaults).filter(([name]) => !process.env[name]?.trim());
  const append = (lines: string[]) => appendFileSync(".env", lines.join("\n") + "\n", { mode: 0o600 });
  if (createdEnv || missing.length) append([...(createdEnv ? [] : [""]), ...missing.map(([k, v]) => `${k}=${v}`)]);

  const applied = await migrateWhenReady(json);
  const generated = !hasKey();
  const encrypted = (await query("SELECT slug FROM tenants WHERE webhook_secret LIKE 'pq1:%' LIMIT 1")).rows[0];
  if (generated) {
    if (encrypted || process.env.REPLYLINE_PUBLIC_KEY) throw new Error("Restore the original REPLYLINE_SECRET_KEY in .env before using this database.");
    process.env.REPLYLINE_SECRET_KEY = generateKey();
    append(["", `REPLYLINE_SECRET_KEY=${process.env.REPLYLINE_SECRET_KEY}`]);
  }
  currentPrivateKey();
  if (encrypted) await getTenant(encrypted.slug); // Refuse to mix encryption keys in one database.

  // A pre-existing database may use a different vector size than a fresh installation.
  const dim = (await query("SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid='chunks'::regclass AND attname='embedding'")).rows[0]?.dim;
  if (dim > 0 && config.embeddingDim !== dim) {
    if (process.env.EMBEDDING_DIM !== undefined) throw new Error(`Set EMBEDDING_DIM=${dim} to match this database.`);
    config.embeddingDim = dim;
    append([`EMBEDDING_DIM=${dim}`]);
  }

  const exists = Boolean((await query("SELECT 1 FROM tenants WHERE slug=$1", [slug])).rowCount);
  // Never reapply a sample over a business's edits or rotate a key on a retry.
  if (!exists) await seed(slug);
  const tenant = await getTenant(slug);
  const key = tenant.api_key_hash ? null : await rotateApiKey(slug);
  const curl = apiRequest(`http://localhost:${config.port}`, slug, key ?? "$REPLYLINE_API_KEY");
  const next = {
    serve: "replyline serve", doctor: "replyline doctor",
    chatwoot: `replyline chatwoot connect ${slug} --url https://chat.example.com --account 1 --base-url https://bot.example.com`,
  };
  const model = process.env.LLM_PROVIDER ?? "fake";
  const note = model === "fake" ? "The sample uses the fake provider. No AI key needed." : `Sample embeddings use fake. Your configured chat provider is ${model}.`;
  if (json) {
    console.log(JSON.stringify({ tenant: slug, created: !exists, created_env: createdEnv, generated_secret: generated, applied, model, note, api_key: key, curl, next }));
    return;
  }
  console.log(`.env ${createdEnv ? "created" : "already exists"}. Encryption key ${generated ? "generated" : "already configured"}. Keep it safe.`);
  console.log(applied.length ? `Applied ${applied.length} migrations.` : "The database is up to date.");
  console.log(exists ? `Tenant "${slug}" already exists. Kept its setup.` : `Created "${slug}" with two tools, the support menu and opening hours.`);
  console.log(note);
  console.log(key ? "Save the API key from the request below. It is shown only now." : "API key already exists. Set REPLYLINE_API_KEY to the key you saved.");
  console.log(`\nStart the server: ${next.serve}\nTry the HTTP API from another terminal:\n${curl}`);
  console.log(`\nCheck setup: ${next.doctor}\nConnect Chatwoot with your URLs and account: ${next.chatwoot}`);
}
