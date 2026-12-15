// Tenants (businesses). Secrets are encrypted at rest and decrypted when a row is read.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { query } from "./db.js";
import { config } from "./config.js";
import { decryptOptional, decryptSecret, encryptSecret, hasKey, sealed } from "./secrets.js";

export type Tenant = {
  id: string;
  slug: string;
  name: string;
  chatwoot_url: string | null;
  chatwoot_account_id: number | null;
  chatwoot_bot_token: string | null;
  webhook_secret: string;
  /** Chatwoot's signing secret for the bot webhook; when set, every webhook must carry a valid signature. */
  chatwoot_hmac_secret: string | null;
  system_prompt: string | null;
  settings: Record<string, unknown>;
  panel_token_hash: string | null;
  api_key_hash: string | null;
  search_language: string;
};

export const FIELD_BOT_TOKEN = "tenants.chatwoot_bot_token";
export const FIELD_WEBHOOK_SECRET = "tenants.webhook_secret";
export const FIELD_HMAC_SECRET = "tenants.chatwoot_hmac_secret";

const fromRow = (row: Tenant): Tenant => hasKey()
  ? {
    ...row,
    chatwoot_bot_token: decryptOptional(row.chatwoot_bot_token, FIELD_BOT_TOKEN),
    webhook_secret: decryptSecret(row.webhook_secret, FIELD_WEBHOOK_SECRET),
    chatwoot_hmac_secret: decryptOptional(row.chatwoot_hmac_secret ?? null, FIELD_HMAC_SECRET),
  }
  : sealed({ ...row }, { chatwoot_bot_token: FIELD_BOT_TOKEN, webhook_secret: FIELD_WEBHOOK_SECRET, chatwoot_hmac_secret: FIELD_HMAC_SECRET });

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class TenantNotFoundError extends Error {}

export async function getTenant(slug: string): Promise<Tenant> {
  const { rows } = await query<Tenant>("SELECT * FROM tenants WHERE slug = $1", [slug]);
  if (!rows[0]) throw new TenantNotFoundError(`Tenant "${slug}" does not exist. Create it with: replyline tenant create ${slug} --name "..."`);
  return fromRow(rows[0]);
}

export async function getTenantById(id: string): Promise<Tenant> {
  const { rows } = await query<Tenant>("SELECT * FROM tenants WHERE id = $1", [id]);
  if (!rows[0]) throw new TenantNotFoundError(`Tenant ${id} does not exist.`);
  return fromRow(rows[0]);
}

export async function resolveTenant(slug?: string): Promise<Tenant> {
  const s = slug ?? config.defaultTenant;
  if (!s) throw new Error("Choose a tenant with --tenant <slug> or the REPLYLINE_TENANT variable.");
  return getTenant(s);
}

/** Checks that Postgres knows the text search configuration (simple, english, spanish, portuguese...). */
export async function checkSearchLanguage(language: string): Promise<string> {
  const { rows } = await query<{ cfgname: string }>("SELECT cfgname FROM pg_ts_config WHERE cfgname = $1", [language]);
  if (!rows[0]) {
    const all = (await query<{ cfgname: string }>("SELECT cfgname FROM pg_ts_config ORDER BY 1")).rows.map((r) => r.cfgname);
    throw new Error(`Unknown search language "${language}". Available: ${all.join(", ")}.`);
  }
  return language;
}

export async function createTenant(input: {
  slug: string; name: string; chatwootUrl?: string; accountId?: number; botToken?: string; systemPrompt?: string; searchLanguage?: string;
}): Promise<Tenant> {
  if (!SLUG_RE.test(input.slug)) throw new Error("The slug uses lowercase letters, numbers and dashes, e.g. my-shop.");
  const language = await checkSearchLanguage(input.searchLanguage ?? "simple");
  const webhookSecret = randomBytes(18).toString("hex");
  const { rows } = await query<Tenant>(
    `INSERT INTO tenants (slug, name, chatwoot_url, chatwoot_account_id, chatwoot_bot_token, system_prompt, webhook_secret, search_language)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::regconfig) RETURNING *`,
    [input.slug, input.name, input.chatwootUrl ?? null, input.accountId ?? null,
      input.botToken ? encryptSecret(input.botToken, FIELD_BOT_TOKEN) : null, input.systemPrompt ?? null,
      encryptSecret(webhookSecret, FIELD_WEBHOOK_SECRET), language],
  );
  // The values are known here, so a machine with only the public key can still print the webhook URL.
  return { ...rows[0], chatwoot_bot_token: input.botToken ?? null, webhook_secret: webhookSecret };
}

export async function updateTenant(slug: string, patch: Partial<{
  name: string; chatwoot_url: string; chatwoot_account_id: number; chatwoot_bot_token: string; system_prompt: string;
  chatwoot_hmac_secret: string | null;
}>): Promise<Tenant> {
  const values: Record<string, unknown> = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  if (typeof values.chatwoot_bot_token === "string") values.chatwoot_bot_token = encryptSecret(values.chatwoot_bot_token, FIELD_BOT_TOKEN);
  if (typeof values.chatwoot_hmac_secret === "string") values.chatwoot_hmac_secret = encryptSecret(values.chatwoot_hmac_secret, FIELD_HMAC_SECRET);
  const allowed = ["name", "chatwoot_url", "chatwoot_account_id", "chatwoot_bot_token", "system_prompt", "chatwoot_hmac_secret"];
  const keys = Object.keys(values).filter((k) => allowed.includes(k));
  if (keys.length === 0) return getTenant(slug);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  const { rows } = await query<Tenant>(`UPDATE tenants SET ${sets} WHERE slug = $1 RETURNING *`, [slug, ...keys.map((k) => values[k])]);
  if (!rows[0]) throw new Error(`Tenant "${slug}" does not exist.`);
  return fromRow(rows[0]);
}

/** Changes the search language and reindexes the tenant's text index. */
export async function setSearchLanguage(slug: string, language: string): Promise<Tenant> {
  await checkSearchLanguage(language);
  const t = await getTenant(slug);
  await query("UPDATE tenants SET search_language = $2::regconfig WHERE id = $1", [t.id, language]);
  await query("UPDATE chunks SET tsv = to_tsvector($2::regconfig, content) WHERE tenant_id = $1", [t.id, language]);
  return getTenant(slug);
}

export async function listTenants(): Promise<Tenant[]> {
  return (await query<Tenant>("SELECT * FROM tenants ORDER BY created_at")).rows.map(fromRow);
}

/** Changes loose tenant settings (e.g. burst_seconds, handoff_message). null removes a setting. */
export async function updateSettings(slug: string, patch: Record<string, unknown>): Promise<Tenant> {
  const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined && v !== null));
  const drop = Object.entries(patch).filter(([, v]) => v === null).map(([k]) => k);
  const { rows } = await query<Tenant>(
    "UPDATE tenants SET settings = (settings || $2::jsonb) - $3::text[] WHERE slug=$1 RETURNING *",
    [slug, JSON.stringify(set), drop],
  );
  if (!rows[0]) throw new Error(`Tenant "${slug}" does not exist.`);
  return fromRow(rows[0]);
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Creates a new web panel token (the previous one stops working) and returns it in clear, once. */
export async function rotatePanelToken(slug: string): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  const { rowCount } = await query("UPDATE tenants SET panel_token_hash=$2 WHERE slug=$1", [slug, sha256(token)]);
  if (!rowCount) throw new Error(`Tenant "${slug}" does not exist.`);
  return token;
}

export function checkPanelToken(tenant: Tenant, token: string | undefined): boolean {
  if (!token || !tenant.panel_token_hash) return false;
  const a = Buffer.from(sha256(token));
  const b = Buffer.from(tenant.panel_token_hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Creates a new API key for the HTTP channel (the previous one stops working) and returns it in clear, once. */
export async function rotateApiKey(slug: string): Promise<string> {
  const key = `rlk_${randomBytes(24).toString("base64url")}`;
  const { rowCount } = await query("UPDATE tenants SET api_key_hash=$2 WHERE slug=$1", [slug, sha256(key)]);
  if (!rowCount) throw new Error(`Tenant "${slug}" does not exist.`);
  return key;
}

export function checkApiKey(tenant: Tenant, key: string | undefined): boolean {
  if (!key || !tenant.api_key_hash) return false;
  const a = Buffer.from(sha256(key));
  const b = Buffer.from(tenant.api_key_hash);
  return a.length === b.length && timingSafeEqual(a, b);
}
