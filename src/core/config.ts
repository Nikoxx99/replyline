// Configuration read from environment variables (see .env.example).
try { process.loadEnvFile(); } catch {}

const env = (key: string, fallback = "") => process.env[key] ?? fallback;
const num = (key: string, fallback: number) => Number(process.env[key] ?? fallback);

export const config = {
  databaseUrl: env("DATABASE_URL", "postgres://replyline:replyline@localhost:5432/replyline"),
  port: num("PORT", 3000),
  llmProvider: env("LLM_PROVIDER", "openai"),
  llmModel: env("LLM_MODEL", "gpt-5-mini"),
  embeddingProvider: env("EMBEDDING_PROVIDER", "openai"),
  embeddingModel: env("EMBEDDING_MODEL", "text-embedding-3-small"),
  embeddingDim: num("EMBEDDING_DIM", 1536),
  openaiBaseUrl: process.env.OPENAI_BASE_URL,
  defaultTenant: process.env.REPLYLINE_TENANT,
  topK: num("RAG_TOP_K", 5),
  historyMessages: num("HISTORY_MESSAGES", 12),
  learnOnResolve: env("LEARN_ON_RESOLVE", "true") === "true",
  burstSeconds: num("BURST_SECONDS", 4),
  transcriptionProvider: env("TRANSCRIPTION_PROVIDER", "openai"),
  transcriptionModel: env("TRANSCRIPTION_MODEL", "gpt-4o-mini-transcribe"),
  images: env("IMAGES", "true") === "true",
  mediaMaxMb: num("MEDIA_MAX_MB", 20),
  toolTimeoutMs: num("TOOL_TIMEOUT_MS", 8000),
  maxToolSteps: num("MAX_TOOL_STEPS", 4),
  llmTimeoutMs: num("LLM_TIMEOUT_MS", 45000),
  maxOutputTokens: num("MAX_OUTPUT_TOKENS", 1024),
  llmPriceInput: num("LLM_PRICE_INPUT", 0),
  llmPriceOutput: num("LLM_PRICE_OUTPUT", 0),
  embeddingPrice: num("EMBEDDING_PRICE", 0),
  publicUrl: process.env.PUBLIC_URL,
  turnLeaseSeconds: num("TURN_LEASE_SECONDS", 180),
  turnMaxAttempts: num("TURN_MAX_ATTEMPTS", 3),
  workerPollMs: num("WORKER_POLL_MS", 2000),
  workerConcurrency: num("WORKER_CONCURRENCY", 8),
  flowTimeoutMinutes: num("FLOW_TIMEOUT_MINUTES", 1440),
};
