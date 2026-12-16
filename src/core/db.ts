import pg from "pg";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { config } from "./config.js";

const makePool = (envKey: string, fallback: number) => {
  const n = Number(process.env[envKey] ?? fallback);
  const p = new pg.Pool({
    connectionString: config.databaseUrl,
    max: Number.isFinite(n) && n > 0 ? n : fallback,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: true,
  });
  // A connection dropped by Postgres (restart, failover) must not take the process down.
  p.on("error", (e) => console.error("[db] idle connection error:", e.message));
  return p;
};

export const pool = makePool("DB_POOL_MAX", 15);
/**
 * Separate connections for per-conversation locks: the turn holding a lock keeps using `pool`,
 * so many concurrent conversations never wait on a connection that is never released.
 */
export const lockPool = makePool("DB_LOCK_POOL_MAX", 20);

export const closeDb = () => Promise.all([pool.end(), lockPool.end()]);
export const query = <T extends pg.QueryResultRow = any>(text: string, params: unknown[] = []) => pool.query<T>(text, params);
/** Formats an array of numbers as pgvector text. */
export const toVector = (v: number[]) => `[${v.join(",")}]`;

export async function withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  const onError = (e: Error) => {
    discard = true;
    console.error("[db] transaction connection error:", e.message);
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    // A broken socket can also fail the rollback. Preserve the original error.
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw e;
  } finally {
    client.off("error", onError);
    client.release(discard);
  }
}

export async function getByPrefix<T extends pg.QueryResultRow>(table: string, tenantId: string, prefix: string, label: string): Promise<T> {
  const { rows } = await query<T>(`SELECT * FROM ${table} WHERE tenant_id=$1 AND id::text LIKE $2 || '%' LIMIT 2`, [tenantId, prefix]);
  if (rows.length === 0) throw new Error(`${label} ${prefix} not found.`);
  if (rows.length > 1) throw new Error(`The prefix ${prefix} matches several ${label.toLowerCase()}s; use more characters.`);
  return rows[0];
}

const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = [join(here, "..", "..", "migrations"), join(here, "..", "migrations"), join(process.cwd(), "migrations")]
  .find(existsSync) ?? join(here, "..", "..", "migrations");

export async function migrate(): Promise<string[]> {
  // One migrator at a time: several replicas (or test processes) may start together.
  return withTx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('replyline:migrate', 0))");
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await c.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const applied: string[] = [];
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(file)) continue;
      const sql = readFileSync(join(migrationsDir, file), "utf8").replaceAll("{{EMBEDDING_DIM}}", String(config.embeddingDim));
      await c.query(sql);
      await c.query("INSERT INTO schema_migrations(name) VALUES ($1)", [file]);
      applied.push(file);
    }
    return applied;
  });
}
