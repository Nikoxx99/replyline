-- Link new replies to the exact input burst, even if more messages arrived during delivery.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_ids bigint[];
CREATE INDEX IF NOT EXISTS messages_bot_review ON messages (tenant_id, id DESC) WHERE role='bot';

-- Live reviews reference existing messages. Only offline comparisons carry their own text.
CREATE TABLE IF NOT EXISTS reply_feedback (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  message_id bigint REFERENCES messages(id) ON DELETE CASCADE,
  fingerprint text,
  question text,
  candidates jsonb,
  ratings jsonb,
  revision integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  UNIQUE (tenant_id, message_id),
  UNIQUE (tenant_id, fingerprint),
  CHECK ((message_id IS NOT NULL AND fingerprint IS NULL AND question IS NULL AND candidates IS NULL)
      OR (message_id IS NULL AND fingerprint IS NOT NULL AND question IS NOT NULL
          AND candidates IS NOT NULL AND jsonb_array_length(candidates)=2)),
  CHECK (ratings IS NULL OR jsonb_array_length(ratings)=CASE WHEN message_id IS NULL THEN 2 ELSE 1 END)
);
CREATE INDEX IF NOT EXISTS feedback_comparisons ON reply_feedback (tenant_id, id DESC) WHERE message_id IS NULL;
