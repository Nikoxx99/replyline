// Configuration read from environment variables (see .env.example).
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
  /** openai | anthropic | fake (fake runs tests without API keys) */
  llmProvider: env("LLM_PROVIDER", "openai")!,
  llmModel: env("LLM_MODEL", "gpt-5-mini")!,
  /** openai | fake. Anthropic has no embeddings API, so use OpenAI or a compatible server. */
  embeddingProvider: env("EMBEDDING_PROVIDER", "openai")!,
  embeddingModel: env("EMBEDDING_MODEL", "text-embedding-3-small")!,
  embeddingDim: Number(env("EMBEDDING_DIM", "1536")),
  /** To use an OpenAI-compatible server (Ollama, vLLM, LiteLLM...). */
  openaiBaseUrl: env("OPENAI_BASE_URL"),
  defaultTenant: env("REPLYLINE_TENANT"),
  topK: Number(env("RAG_TOP_K", "5")),
  historyMessages: Number(env("HISTORY_MESSAGES", "12")),
  learnOnResolve: env("LEARN_ON_RESOLVE", "true") === "true",
  /** Seconds to wait for the customer to finish typing before replying. 0 = reply to every message. */
  burstSeconds: Number(env("BURST_SECONDS", "4")),
  /** Voice notes: openai | fake | off */
  transcriptionProvider: env("TRANSCRIPTION_PROVIDER", "openai")!,
  transcriptionModel: env("TRANSCRIPTION_MODEL", "gpt-4o-mini-transcribe")!,
  /** Describe customer images with the answering model (it must accept images). */
  images: env("IMAGES", "true") === "true",
  mediaMaxMb: Number(env("MEDIA_MAX_MB", "20")),
  /** Agent tools: timeout per call and maximum steps per answer. */
  toolTimeoutMs: Number(env("TOOL_TIMEOUT_MS", "8000")),
  maxToolSteps: Number(env("MAX_TOOL_STEPS", "4")),
  /** A model call that takes longer is aborted (the turn retries); and a cap on each answer's length and cost. */
  llmTimeoutMs: Number(env("LLM_TIMEOUT_MS", "45000")),
  maxOutputTokens: Number(env("MAX_OUTPUT_TOKENS", "1024")),
  /** USD per million tokens, to turn usage into money for budgets (a tenant's budget can override them). */
  llmPriceInput: Number(env("LLM_PRICE_INPUT", "0")),
  llmPriceOutput: Number(env("LLM_PRICE_OUTPUT", "0")),
  embeddingPrice: Number(env("EMBEDDING_PRICE", "0")),
  /** Public URL of the server, used for panel and webhook links. */
  publicUrl: env("PUBLIC_URL"),
  /** Durable turns: how long a worker owns a turn, how often idle workers look for turns, and how many run at once. */
  turnLeaseSeconds: Number(env("TURN_LEASE_SECONDS", "180")),
  turnMaxAttempts: Number(env("TURN_MAX_ATTEMPTS", "3")),
  workerPollMs: Number(env("WORKER_POLL_MS", "2000")),
  workerConcurrency: Number(env("WORKER_CONCURRENCY", "8")),
  /** A flow session left idle this long starts over. */
  flowTimeoutMinutes: Number(env("FLOW_TIMEOUT_MINUTES", "1440")),
};
