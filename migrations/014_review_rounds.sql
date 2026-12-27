-- Each invitation belongs to one round. Only the owner curates its snapshots.
CREATE TABLE IF NOT EXISTS review_rounds (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,id)
);
CREATE TABLE IF NOT EXISTS reviewers (
  tenant_id uuid NOT NULL,
  round_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  token_hash text,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '30 days',
  PRIMARY KEY (tenant_id,round_id,id),
  FOREIGN KEY (tenant_id,round_id) REFERENCES review_rounds ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS reviewer_names ON reviewers(tenant_id,round_id,lower(name));
CREATE TABLE IF NOT EXISTS review_cases (
  tenant_id uuid NOT NULL,
  round_id uuid NOT NULL,
  id bigserial,
  source text NOT NULL CHECK (source IN ('bot','comparisons')),
  source_id bigint NOT NULL,
  question text NOT NULL,
  replies text[] NOT NULL CHECK (cardinality(replies) BETWEEN 1 AND 2),
  revision int NOT NULL DEFAULT 0,
  decision text CHECK (decision IN ('approved','excluded')),
  selected uuid,
  PRIMARY KEY (tenant_id,round_id,id),
  UNIQUE (tenant_id,round_id,source,source_id),
  FOREIGN KEY (tenant_id,round_id) REFERENCES review_rounds ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,round_id,selected) REFERENCES reviewers ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS review_votes (
  tenant_id uuid NOT NULL,
  round_id uuid NOT NULL,
  case_id bigint NOT NULL,
  reviewer_id uuid NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('rated','unsure','unsafe')),
  ratings jsonb NOT NULL,
  note text NOT NULL,
  revision int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id,round_id,case_id,reviewer_id),
  FOREIGN KEY (tenant_id,round_id,case_id) REFERENCES review_cases ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,round_id,reviewer_id) REFERENCES reviewers ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS reviewer_progress ON review_votes(tenant_id,round_id,reviewer_id);
