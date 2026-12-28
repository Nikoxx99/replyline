-- Review history only. Published knowledge and tests use the regular document and eval tables.
CREATE TABLE IF NOT EXISTS learn_proposals (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  fingerprint text NOT NULL,
  source text NOT NULL CHECK (source IN ('review','comparison','bot','outcome')),
  occurrences integer NOT NULL CHECK (occurrences > 0),
  question text NOT NULL,
  answer text NOT NULL,
  must_include text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','passed','failed','published','rejected')),
  revision integer NOT NULL DEFAULT 1,
  checked_against text,
  failures text[] NOT NULL DEFAULT '{}',
  preview text,
  document_id uuid,
  eval_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id),
  UNIQUE (tenant_id,fingerprint)
);
CREATE INDEX IF NOT EXISTS learn_recent ON learn_proposals (tenant_id,updated_at DESC,id);
CREATE INDEX IF NOT EXISTS review_source ON review_cases (tenant_id,source,source_id);
