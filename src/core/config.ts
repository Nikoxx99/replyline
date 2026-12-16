// Configuration read from environment variables (see .env.example).
try { process.loadEnvFile(); } catch {}

const env = (key: string, fallback = "") => process.env[key] ?? fallback;
const num = (key: string, fallback: number) => Number(process.env[key] ?? fallback);

export const config = {
  databaseUrl: env("DATABASE_URL", "postgres://replyline:replyline@localhost:5432/replyline"),
  port: num("PORT", 3000),
  /** openai | anthropic | fake (fake runs tests without API keys) */
  llmProvider: env("LLM_PROVIDER", "openai"),
  llmModel: env("LLM_MODEL", "gpt-5-mini"),
  /** openai | fake. Anthropic has no embeddings API, so use OpenAI or a compatible server. */
  embeddingProvider: env("EMBEDDING_PROVIDER", "openai"),
  embeddingModel: env("EMBEDDING_MODEL", "text-embedding-3-small"),
  embeddingDim: num("EMBEDDING_DIM", 1536),
  /** To use an OpenAI-compatible server (Ollama, vLLM, LiteLLM...). */
  openaiBaseUrl: process.env.OPENAI_BASE_URL,
  defaultTenant: process.env.REPLYLINE_TENANT,
  topK: num("RAG_TOP_K", 5),
  historyMessages: num("HISTORY_MESSAGES", 12),
  learnOnResolve: env("LEARN_ON_RESOLVE", "true") === "true",
  /** Seconds to wait for the customer to finish typing before replying. 0 = reply to every message. */
  burstSeconds: num("BURST_SECONDS", 4),
  /** Voice notes: openai | fake | off */
  transcriptionProvider: env("TRANSCRIPTION_PROVIDER", "openai"),
  transcriptionModel: env("TRANSCRIPTION_MODEL", "gpt-4o-mini-transcribe"),
  /** Describe customer images with the answering model (it must accept images). */
  images: env("IMAGES", "true") === "true",
  mediaMaxMb: num("MEDIA_MAX_MB", 20),
  /** Agent tools: timeout per call and maximum steps per answer. */
  toolTimeoutMs: num("TOOL_TIMEOUT_MS", 8000),
  maxToolSteps: num("MAX_TOOL_STEPS", 4),
  /** A model call that takes longer is aborted (the turn retries); and a cap on each answer's length and cost. */
  llmTimeoutMs: num("LLM_TIMEOUT_MS", 45000),
  maxOutputTokens: num("MAX_OUTPUT_TOKENS", 1024),
  /** USD per million tokens, to turn usage into money for budgets (a tenant's budget can override them). */
  llmPriceInput: num("LLM_PRICE_INPUT", 0),
  llmPriceOutput: num("LLM_PRICE_OUTPUT", 0),
  embeddingPrice: num("EMBEDDING_PRICE", 0),
  /** Public URL of the server, used for panel and webhook links. */
  publicUrl: process.env.PUBLIC_URL,
  /** Durable turns: how long a worker owns a turn, how often idle workers look for turns, and how many run at once. */
  turnLeaseSeconds: num("TURN_LEASE_SECONDS", 180),
  turnMaxAttempts: num("TURN_MAX_ATTEMPTS", 3),
  workerPollMs: num("WORKER_POLL_MS", 2000),
  workerConcurrency: num("WORKER_CONCURRENCY", 8),
  /** A flow session left idle this long starts over. */
  flowTimeoutMinutes: num("FLOW_TIMEOUT_MINUTES", 1440),
};
