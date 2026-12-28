-- What a review says about the whole case: preference strength, right action, reason, time spent.
-- Scores per reply live in the ratings array. Earlier good/bad/rewrite reviews stay as they are.
ALTER TABLE reply_feedback ADD COLUMN IF NOT EXISTS assessment jsonb;
ALTER TABLE review_votes ADD COLUMN IF NOT EXISTS assessment jsonb;

-- The exact system prompt behind a draft, stored once per tenant however many drafts used it.
CREATE TABLE IF NOT EXISTS draft_prompts (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  hash text NOT NULL,
  content text NOT NULL,
  PRIMARY KEY (tenant_id, hash)
);

-- Replies the bot would have given while it only observes. They never enter `messages`, so no later
-- answer reads them as something the customer was told.
CREATE TABLE IF NOT EXISTS reply_drafts (
  id bigserial PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id bigint NOT NULL,
  reply_to_ids bigint[] NOT NULL,
  history_ids bigint[] NOT NULL,
  candidates jsonb NOT NULL CHECK (jsonb_array_length(candidates) BETWEEN 1 AND 2),
  provenance jsonb NOT NULL,
  -- Whole conversations are held out, so evaluation never shares a conversation with training.
  evaluation boolean NOT NULL,
  ratings jsonb,
  assessment jsonb,
  revision integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  CHECK (ratings IS NULL OR jsonb_array_length(ratings)=jsonb_array_length(candidates))
);
CREATE INDEX IF NOT EXISTS reply_drafts_queue ON reply_drafts (tenant_id, id DESC);

ALTER TABLE review_cases DROP CONSTRAINT IF EXISTS review_cases_source_check;
ALTER TABLE review_cases ADD CONSTRAINT review_cases_source_check CHECK (source IN ('bot','comparisons','drafts'));
