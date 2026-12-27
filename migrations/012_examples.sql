-- Opt-in review queue. Nothing here is used by the live agent.
CREATE TABLE IF NOT EXISTS examples (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('conversation','chatwoot','import','manual')),
  thread_key text,
  fingerprint text NOT NULL,
  question_key text,
  question text NOT NULL,
  answer text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','training','evaluation','rejected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  reviewed_by text,
  UNIQUE (tenant_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS examples_queue ON examples (tenant_id, status, created_at, id);
CREATE INDEX IF NOT EXISTS examples_thread ON examples (tenant_id, thread_key);
CREATE UNIQUE INDEX IF NOT EXISTS examples_approved_question ON examples (tenant_id, question_key)
  WHERE status IN ('training','evaluation');
