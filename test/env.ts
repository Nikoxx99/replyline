// Se importa antes que cualquier módulo de Replyline: deja todo en modo de prueba, sin llaves.
process.env.LLM_PROVIDER = "fake";
process.env.EMBEDDING_PROVIDER = "fake";
process.env.TRANSCRIPTION_PROVIDER = "fake";
process.env.EMBEDDING_DIM ??= "256";
process.env.DATABASE_URL ??= "postgres://replyline:replyline@localhost:5432/replyline_test";
process.env.BURST_SECONDS = "0";
process.env.LEARN_ON_RESOLVE = "true";
