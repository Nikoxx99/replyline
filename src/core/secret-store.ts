// Maintenance of the secrets stored in the database: encrypt values saved in plain text and rotate the key.
import { pool, query } from "./db.js";
import { currentPrivateKey, decryptSecret, encryptSecret, isEncrypted, parsePrivateKey } from "./secrets.js";
import { FIELD_BOT_TOKEN, FIELD_HMAC_SECRET, FIELD_WEBHOOK_SECRET } from "./tenants.js";
import { FIELD_TOOL_HEADERS } from "./tools.js";

export type SecretReport = { tenantFields: number; tools: number };

/**
 * Re-encrypts the stored secrets with the current key, in one transaction.
 * Without `oldKeys`, only plain-text values (saved before encryption existed) are encrypted.
 * With `oldKeys`, every value is decrypted with any of those keys (or the current one) and re-encrypted.
 */
export async function reencryptAll(oldKeys: string[] = []): Promise<SecretReport> {
  const current = currentPrivateKey();
  const keys = [current, ...oldKeys.map(parsePrivateKey)];
  const rotating = oldKeys.length > 0;
  const redo = (value: string, field: string) => encryptSecret(decryptSecret(value, field, keys), field, current.public);
  const needsWork = (v: string | null) => v !== null && (rotating || !isEncrypted(v));
  const report: SecretReport = { tenantFields: 0, tools: 0 };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const tenants = await client.query<{ id: string; chatwoot_bot_token: string | null; webhook_secret: string; chatwoot_hmac_secret: string | null }>(
      "SELECT id, chatwoot_bot_token, webhook_secret, chatwoot_hmac_secret FROM tenants FOR UPDATE",
    );
    for (const t of tenants.rows) {
      if (needsWork(t.chatwoot_bot_token)) {
        await client.query("UPDATE tenants SET chatwoot_bot_token=$2 WHERE id=$1", [t.id, redo(t.chatwoot_bot_token!, FIELD_BOT_TOKEN)]);
        report.tenantFields++;
      }
      if (needsWork(t.webhook_secret)) {
        await client.query("UPDATE tenants SET webhook_secret=$2 WHERE id=$1", [t.id, redo(t.webhook_secret, FIELD_WEBHOOK_SECRET)]);
        report.tenantFields++;
      }
      if (needsWork(t.chatwoot_hmac_secret)) {
        await client.query("UPDATE tenants SET chatwoot_hmac_secret=$2 WHERE id=$1", [t.id, redo(t.chatwoot_hmac_secret!, FIELD_HMAC_SECRET)]);
        report.tenantFields++;
      }
    }
    const tools = await client.query<{ id: string; headers: Record<string, string>; headers_enc: string | null }>(
      "SELECT id, headers, headers_enc FROM agent_tools FOR UPDATE",
    );
    for (const t of tools.rows) {
      if (t.headers_enc === null) {
        await client.query("UPDATE agent_tools SET headers='{}', headers_enc=$2 WHERE id=$1",
          [t.id, encryptSecret(JSON.stringify(t.headers ?? {}), FIELD_TOOL_HEADERS, current.public)]);
        report.tools++;
      } else if (rotating) {
        await client.query("UPDATE agent_tools SET headers_enc=$2 WHERE id=$1", [t.id, redo(t.headers_enc, FIELD_TOOL_HEADERS)]);
        report.tools++;
      }
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  return report;
}

/** How many secrets are still stored in plain text. */
export async function countPlaintext(): Promise<number> {
  const { rows } = await query<{ n: number }>(
    `SELECT (SELECT count(*) FROM tenants WHERE chatwoot_bot_token IS NOT NULL AND chatwoot_bot_token NOT LIKE 'pq1:%')
          + (SELECT count(*) FROM tenants WHERE webhook_secret NOT LIKE 'pq1:%')
          + (SELECT count(*) FROM tenants WHERE chatwoot_hmac_secret IS NOT NULL AND chatwoot_hmac_secret NOT LIKE 'pq1:%')
          + (SELECT count(*) FROM agent_tools WHERE headers_enc IS NULL) AS n`,
  );
  return Number(rows[0].n);
}
