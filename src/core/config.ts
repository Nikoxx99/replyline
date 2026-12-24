// Configuration read from environment variables (see .env.example).
try { process.loadEnvFile(); } catch {}

const env = (key: string, fallback = "") => process.env[key] ?? fallback;
const num = (key: string, fallback: number) => Number(process.env[key] ?? fallback);

/** Models used when the environment names none. Cloudflare's run on the daily free allowance of Workers AI. */
const DEFAULTS: Record<string, { llm?: string; image?: string; embedding?: string; dim?: number; transcription?: string }> = {
  openai: { llm: "gpt-6-luna", embedding: "text-embedding-3-small", dim: 1536, transcription: "gpt-transcribe" },
  cohere: { transcription: "cohere-transcribe-2.0" },
  cloudflare: { llm: "@cf/openai/gpt-oss-120b", image: "@cf/google/gemma-4-26b-a4b-it", embedding: "@cf/baai/bge-m3", dim: 1024, transcription: "@cf/openai/whisper-large-v3-turbo" },
};
const llmProvider = env("LLM_PROVIDER", "openai");
const embeddingProvider = env("EMBEDDING_PROVIDER", "openai");
const transcriptionProvider = env("TRANSCRIPTION_PROVIDER", "openai");

export const config = {
  databaseUrl: env("DATABASE_URL", "postgres://replyline:replyline@localhost:5432/replyline"),
  port: num("PORT", 3000),
  /** openai | anthropic | cloudflare | fake (fake runs tests without API keys) */
  llmProvider,
  llmModel: process.env.LLM_MODEL || (DEFAULTS[llmProvider]?.llm ?? ""),
  /** none | low | medium | high..., as the model names them. Empty = the model's own default. */
  reasoningEffort: process.env.LLM_REASONING_EFFORT ?? (DEFAULTS[llmProvider] && !process.env.LLM_MODEL ? "low" : ""),
  /** openai | cloudflare | fake. Anthropic has no embeddings API, so use another provider or a compatible server. */
  embeddingProvider,
  embeddingModel: process.env.EMBEDDING_MODEL || (DEFAULTS[embeddingProvider]?.embedding ?? ""),
  embeddingDim: num("EMBEDDING_DIM", DEFAULTS[embeddingProvider]?.dim ?? 1536),
  /** To use an OpenAI-compatible server (Ollama, vLLM, LiteLLM...). */
  openaiBaseUrl: process.env.OPENAI_BASE_URL,
  /** Cloudflare Workers AI account; its token is read from CLOUDFLARE_API_TOKEN. */
  cloudflareAccountId: env("CLOUDFLARE_ACCOUNT_ID"),
  cloudflareApiUrl: env("CLOUDFLARE_API_URL", "https://api.cloudflare.com/client/v4"),
  /** Cohere is used for voice notes only; its key is read from COHERE_API_KEY. */
  cohereApiUrl: env("COHERE_API_URL", "https://api.cohere.com/v2"),
  defaultTenant: process.env.REPLYLINE_TENANT,
  topK: num("RAG_TOP_K", 5),
  /** A knowledge base up to this size goes whole into every answer, so nothing is left for search to miss. 0 = always search. */
  wholeKnowledgeBytes: num("WHOLE_KNOWLEDGE_BYTES", 12_000),
  historyMessages: num("HISTORY_MESSAGES", 12),
  learnOnResolve: env("LEARN_ON_RESOLVE", "true") === "true",
  /** Seconds to wait for the customer to finish typing before replying. 0 = reply to every message. */
  burstSeconds: num("BURST_SECONDS", 4),
  /** Voice notes: openai | cloudflare | cohere | fake | off */
  transcriptionProvider,
  transcriptionModel: process.env.TRANSCRIPTION_MODEL || (DEFAULTS[transcriptionProvider]?.transcription ?? ""),
  /** Describe customer images with IMAGE_MODEL, or with the answering model when it is empty (it must accept images). */
  images: env("IMAGES", "true") === "true",
  imageModel: process.env.IMAGE_MODEL || (process.env.LLM_MODEL ? "" : DEFAULTS[llmProvider]?.image ?? ""),
  mediaMaxMb: num("MEDIA_MAX_MB", 20),
  /** Agent tools: timeout per call and maximum steps per answer. */
  toolTimeoutMs: num("TOOL_TIMEOUT_MS", 8000),
  maxToolSteps: num("MAX_TOOL_STEPS", 4),
  /** A model call that takes longer is aborted (the turn retries); and a cap on each answer's length and cost.
   *  Reasoning counts towards the cap, so a low one can leave no room for the answer itself. */
  llmTimeoutMs: num("LLM_TIMEOUT_MS", 45000),
  maxOutputTokens: num("MAX_OUTPUT_TOKENS", 8192),
  /** USD per million tokens, to turn usage into money for budgets (a tenant's budget can override them). */
  llmPriceInput: num("LLM_PRICE_INPUT", 0),
  llmPriceOutput: num("LLM_PRICE_OUTPUT", 0),
  embeddingPrice: num("EMBEDDING_PRICE", 0),
  /** USD per minute of audio. */
  transcriptionPrice: num("TRANSCRIPTION_PRICE", 0),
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
