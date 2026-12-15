import pg from "pg";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { config } from "./config.js";

const poolMax = Number(process.env.DB_POOL_MAX ?? 15);
const lockPoolMax = Number(process.env.DB_LOCK_POOL_MAX ?? 20);

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number.isFinite(poolMax) && poolMax > 0 ? poolMax : 15,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  allowExitOnIdle: true,
});
/**
 * Separate connections for per-conversation locks: the turn holding a lock keeps using `pool`,
 * so many concurrent conversations never wait on a connection that is never released.
 */
export const lockPool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number.isFinite(lockPoolMax) && lockPoolMax > 0 ? lockPoolMax : 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  allowExitOnIdle: true,
});

// A connection dropped by Postgres (restart, failover) must not take the process down.
for (const p of [pool, lockPool]) p.on("error", (e) => console.error("[db] idle connection error:", e.message));

export async function closeDb() {
  await Promise.all([pool.end(), lockPool.end()]);
}

export async function query<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = []) {
  return pool.query<T>(text, params);
}

/** Formats an array of numbers as pgvector text. */
export const toVector = (v: number[]) => `[${v.join(",")}]`;

function resolveMigrationsDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, "..", "..", "migrations"), join(here, "..", "migrations"), join(process.cwd(), "migrations")]) {
    if (existsSync(candidate)) return candidate;
  }
  return join(here, "..", "..", "migrations");
}

const migrationsDir = resolveMigrationsDir();

export async function migrate(): Promise<string[]> {
  // One migrator at a time: several replicas (or test processes) may start together.
  const lock = await pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(hashtextextended('replyline:migrate', 0))");
    return await migrateLocked();
  } finally {
    await lock.query("SELECT pg_advisory_unlock(hashtextextended('replyline:migrate', 0))").catch(() => {});
    lock.release();
  }
}

async function migrateLocked(): Promise<string[]> {
  await query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
  const applied: string[] = [];
  for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), "utf8").replaceAll("{{EMBEDDING_DIM}}", String(config.embeddingDim));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations(name) VALUES ($1)", [file]);
      await client.query("COMMIT");
      applied.push(file);
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  return applied;
}
