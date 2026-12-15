import pg from "pg";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { config } from "./config.js";

export const pool = new pg.Pool({ connectionString: config.databaseUrl });
/**
 * Conexiones aparte para los bloqueos por conversación: el turno que tiene el bloqueo sigue usando `pool`,
 * así muchas conversaciones a la vez no se quedan esperando una conexión que nunca se libera.
 */
export const lockPool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });

export async function closeDb() {
  await Promise.all([pool.end(), lockPool.end()]);
}

export async function query<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = []) {
  return pool.query<T>(text, params);
}

/** Convierte un arreglo de números al formato de texto que entiende pgvector. */
export const toVector = (v: number[]) => `[${v.join(",")}]`;

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

export async function migrate(): Promise<string[]> {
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
