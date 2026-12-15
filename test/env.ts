// Imported before any Replyline module: puts everything in test mode, with no API keys.
import { generateKey } from "../src/core/secrets.js";

process.env.LLM_PROVIDER = "fake";
process.env.EMBEDDING_PROVIDER = "fake";
process.env.TRANSCRIPTION_PROVIDER = "fake";
process.env.EMBEDDING_DIM ??= "256";
process.env.DATABASE_URL ??= "postgres://replyline:replyline@localhost:5432/replyline_test";
process.env.BURST_SECONDS = "0";
process.env.LEARN_ON_RESOLVE = "true";
// A fresh key per run: the tests never depend on a key stored anywhere.
process.env.REPLYLINE_SECRET_KEY = generateKey();
