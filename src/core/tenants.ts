import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { query } from "./db.js";
import { config } from "./config.js";

export type Tenant = {
  id: string;
  slug: string;
  name: string;
  chatwoot_url: string | null;
  chatwoot_account_id: number | null;
  chatwoot_bot_token: string | null;
  webhook_secret: string;
  system_prompt: string | null;
  settings: Record<string, unknown>;
  panel_token_hash: string | null;
};

export async function getTenant(slug: string): Promise<Tenant> {
  const { rows } = await query<Tenant>("SELECT * FROM tenants WHERE slug = $1", [slug]);
  if (!rows[0]) throw new Error(`No existe la empresa "${slug}". Créala con: replyline empresa crear ${slug}`);
  return rows[0];
}

export async function resolveTenant(slug?: string): Promise<Tenant> {
  const s = slug ?? config.defaultTenant;
  if (!s) throw new Error("Indica la empresa con --empresa <slug> o la variable REPLYLINE_TENANT.");
  return getTenant(s);
}

export async function createTenant(input: {
  slug: string; name: string; chatwootUrl?: string; accountId?: number; botToken?: string; systemPrompt?: string;
}): Promise<Tenant> {
  const { rows } = await query<Tenant>(
    `INSERT INTO tenants (slug, name, chatwoot_url, chatwoot_account_id, chatwoot_bot_token, system_prompt)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [input.slug, input.name, input.chatwootUrl ?? null, input.accountId ?? null, input.botToken ?? null, input.systemPrompt ?? null],
  );
  return rows[0];
}

export async function updateTenant(slug: string, patch: Partial<{
  name: string; chatwoot_url: string; chatwoot_account_id: number; chatwoot_bot_token: string; system_prompt: string;
}>): Promise<Tenant> {
  const allowed = ["name", "chatwoot_url", "chatwoot_account_id", "chatwoot_bot_token", "system_prompt"];
  const keys = Object.keys(patch).filter((k) => allowed.includes(k) && (patch as any)[k] !== undefined);
  if (keys.length === 0) return getTenant(slug);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  const { rows } = await query<Tenant>(`UPDATE tenants SET ${sets} WHERE slug = $1 RETURNING *`, [slug, ...keys.map((k) => (patch as any)[k])]);
  if (!rows[0]) throw new Error(`No existe la empresa "${slug}".`);
  return rows[0];
}

export async function listTenants(): Promise<Tenant[]> {
  return (await query<Tenant>("SELECT * FROM tenants ORDER BY created_at")).rows;
}

/** Cambia ajustes sueltos de la empresa (p. ej. burst_seconds, handoff_message). null borra el ajuste. */
export async function updateSettings(slug: string, patch: Record<string, unknown>): Promise<Tenant> {
  const set = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined && v !== null));
  const drop = Object.entries(patch).filter(([, v]) => v === null).map(([k]) => k);
  const { rows } = await query<Tenant>(
    "UPDATE tenants SET settings = (settings || $2::jsonb) - $3::text[] WHERE slug=$1 RETURNING *",
    [slug, JSON.stringify(set), drop],
  );
  if (!rows[0]) throw new Error(`No existe la empresa "${slug}".`);
  return rows[0];
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Genera un token nuevo para el panel web (el anterior deja de servir) y devuelve el token en claro una sola vez. */
export async function rotatePanelToken(slug: string): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  const { rowCount } = await query("UPDATE tenants SET panel_token_hash=$2 WHERE slug=$1", [slug, sha256(token)]);
  if (!rowCount) throw new Error(`No existe la empresa "${slug}".`);
  return token;
}

export function checkPanelToken(tenant: Tenant, token: string | undefined): boolean {
  if (!token || !tenant.panel_token_hash) return false;
  const a = Buffer.from(sha256(token));
  const b = Buffer.from(tenant.panel_token_hash);
  return a.length === b.length && timingSafeEqual(a, b);
}
