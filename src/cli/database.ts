import pg from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { config } from "../core/config.js";
import { migrate } from "../core/db.js";

export const dbFix = "Start Postgres (docker compose up -d db) and set DATABASE_URL in .env to the correct host, port, database and credentials.";

export function cliError(e: any): string {
  const message = e?.message || e?.code || String(e);
  if (e?.code === "ECONNREFUSED") return `Postgres refused the connection. ${dbFix}`;
  if (e?.code === "42P01" || /relation ".+" does not exist/.test(message)) return `${message} — run replyline db migrate`;
  if (/extension "vector" is not available/.test(message)) return "Install pgvector on your Postgres server, then run replyline db migrate.";
  return message;
}

// Retry connection failures only. Never replay a failed migration or wait on bad credentials.
export async function migrateWhenReady(json: boolean) {
  const deadline = Date.now() + 30_000;
  let backoff = 250;
  for (;;) {
    const client = new pg.Client({ connectionString: config.databaseUrl, connectionTimeoutMillis: Math.max(1, Math.min(3000, deadline - Date.now())) });
    try {
      await client.connect();
      break;
    } catch (e: any) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || ["28P01", "28000", "3D000", "ERR_INVALID_URL"].includes(e.code)) {
        throw new Error(`Cannot connect to Postgres (${e.code ?? "connection timed out"}). ${dbFix}`);
      }
      if (!json && backoff === 250) console.error("Waiting for Postgres (up to 30 seconds)...");
      await delay(Math.min(backoff, remaining));
      backoff = Math.min(3000, backoff * 2);
    } finally {
      await client.end().catch(() => {});
    }
  }
  return migrate();
}
