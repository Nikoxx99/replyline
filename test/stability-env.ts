// Imported before any Replyline module by the stability tests.
// Every test file gets its own Postgres schema inside the same database: servers started here run a turn worker
// that claims every due turn it can see, so sharing tables with the other test files would mix their turns.
import "./env.js";
import pg from "pg";

export const schema = `rl_stability_${process.pid}_${Date.now().toString(36)}`;

/** The same database with another schema first in the search path. */
export function urlFor(schemaName: string, base: string): string {
  const u = new URL(base);
  u.searchParams.set("options", `-c search_path=${schemaName},public`);
  return u.toString();
}

const baseUrl = process.env.DATABASE_URL!;
// Synchronous on purpose: src/core/config.ts reads it as soon as the next import runs.
process.env.DATABASE_URL = urlFor(schema, baseUrl);
process.env.OPENAI_API_KEY = "test-key";
// The tests that talk to a fake provider over HTTP need names; the fake provider has none.
process.env.LLM_MODEL = "test-chat";
process.env.EMBEDDING_MODEL = "test-embedding";
process.env.TRANSCRIPTION_MODEL = "test-voice";
// These tests are about search and its provider; a knowledge base this small would skip both.
process.env.WHOLE_KNOWLEDGE_BYTES = "0";

/** Runs SQL outside Replyline's pools. */
export async function admin<T extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: baseUrl });
  client.on("error", () => {});
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

/** Creates an empty schema; the extensions stay in public so dropping the schema never takes them along. */
export async function createSchema(name = schema): Promise<string> {
  for (const ext of ["vector", "pgcrypto", "btree_gin"]) {
    await admin(`CREATE EXTENSION IF NOT EXISTS ${ext} SCHEMA public`).catch(() => {});
  }
  await admin(`CREATE SCHEMA ${name}`);
  return urlFor(name, baseUrl);
}

export const dropSchema = (name = schema) => admin(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
