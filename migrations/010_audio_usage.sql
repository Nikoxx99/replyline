-- Voice-note transcription is billed by the length of the audio, not by tokens. Idempotent.

ALTER TABLE llm_usage ADD COLUMN IF NOT EXISTS audio_ms bigint NOT NULL DEFAULT 0;
