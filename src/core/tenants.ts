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
