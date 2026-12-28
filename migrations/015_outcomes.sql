-- Goals are configuration. Results stay in place when a goal is retired.
CREATE TABLE IF NOT EXISTS outcome_goals (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  goal text NOT NULL,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (tenant_id, goal)
);

-- One current result per goal and conversation, across all channels.
CREATE TABLE IF NOT EXISTS outcomes (
  tenant_id uuid NOT NULL,
  goal text NOT NULL,
  conversation_id integer NOT NULL CHECK (conversation_id <> 0),
  status text NOT NULL CHECK (status IN ('pending','success','failure')),
  reason text,
  human_minutes integer NOT NULL CHECK (human_minutes >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, goal, conversation_id),
  FOREIGN KEY (tenant_id, goal) REFERENCES outcome_goals(tenant_id, goal) ON DELETE CASCADE,
  CHECK ((status = 'failure') = (reason IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS outcomes_period_idx ON outcomes(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS outcomes_conversation_idx ON outcomes(tenant_id, conversation_id);
CREATE INDEX IF NOT EXISTS outcomes_failures_idx ON outcomes(tenant_id, goal, reason, updated_at DESC)
  WHERE status = 'failure';

-- Keep receipts even after a correction so delayed retries cannot undo it.
CREATE TABLE IF NOT EXISTS outcome_receipts (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key_hash bytea NOT NULL,
  request_hash bytea NOT NULL,
  PRIMARY KEY (tenant_id, key_hash)
);
