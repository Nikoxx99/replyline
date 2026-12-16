-- Durable turns, second pass (docs/reliability-audit.md): retries that never repeat what was already done,
-- a takeover that Replyline remembers, and answers the HTTP API can give again. Idempotent.

-- Versions never repeat, not even after a turn row is deleted and created again (R03).
CREATE SEQUENCE IF NOT EXISTS turn_version_seq AS integer CYCLE;
SELECT setval('turn_version_seq', GREATEST((SELECT coalesce(max(version), 0) FROM turn_jobs) + 1, 1), false)
WHERE (SELECT last_value FROM turn_version_seq) <= (SELECT coalesce(max(version), 0) FROM turn_jobs);
ALTER TABLE turn_jobs ALTER COLUMN version SET DEFAULT nextval('turn_version_seq');

-- Who holds the claim (a fresh id per claim), and how far the turn got: its plan, what was delivered,
-- tool results, delivery receipts (R11, R12, R13, R14, R08).
ALTER TABLE turn_jobs ADD COLUMN IF NOT EXISTS claimed_by uuid;
ALTER TABLE turn_jobs ADD COLUMN IF NOT EXISTS state jsonb;

-- What the HTTP API answered for a message, so a repeated request gets the same answer (R05).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply jsonb;

-- Replyline's own memory of a takeover, so a late webhook or a failed status change never wakes the bot (R16, R17).
CREATE TABLE IF NOT EXISTS conversation_state (
  tenant_id             uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id       integer NOT NULL,
  human_since           timestamptz,
  last_human_message_id bigint,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id)
);
