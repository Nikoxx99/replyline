// Configuración leída de variables de entorno (ver .env.example).
import { readFileSync, existsSync } from "node:fs";

function loadDotEnv(path = ".env") {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    const value = m[2].replace(/^["']|["']$/g, "");
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
loadDotEnv();

const env = (key: string, fallback?: string) => process.env[key] ?? fallback;

export const config = {
  databaseUrl: env("DATABASE_URL", "postgres://replyline:replyline@localhost:5432/replyline")!,
  port: Number(env("PORT", "3000")),
  /** openai | anthropic | fake (fake sirve para pruebas sin llaves) */
  llmProvider: env("LLM_PROVIDER", "openai")!,
  llmModel: env("LLM_MODEL", "gpt-5-mini")!,
  /** openai | fake. Anthropic no ofrece embeddings, así que se usa OpenAI o uno compatible. */
  embeddingProvider: env("EMBEDDING_PROVIDER", "openai")!,
  embeddingModel: env("EMBEDDING_MODEL", "text-embedding-3-small")!,
  embeddingDim: Number(env("EMBEDDING_DIM", "1536")),
  /** Para usar un servidor compatible con OpenAI (Ollama, vLLM, LiteLLM...). */
  openaiBaseUrl: env("OPENAI_BASE_URL"),
  defaultTenant: env("REPLYLINE_TENANT"),
  topK: Number(env("RAG_TOP_K", "5")),
  historyMessages: Number(env("HISTORY_MESSAGES", "12")),
  learnOnResolve: env("LEARN_ON_RESOLVE", "true") === "true",
};
