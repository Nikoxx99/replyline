-- Replyline v0.2: agent tools, evals, web panel and metrics.

-- Tools: HTTP calls to the business's API (orders, inventory...) the agent can use.
CREATE TABLE IF NOT EXISTS agent_tools (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{1,47}$'),
  description  text NOT NULL,
  method       text NOT NULL DEFAULT 'GET' CHECK (method IN ('GET','POST')),
  url          text NOT NULL,                       -- supports {param}, e.g. https://api.shop.com/orders/{number}
  headers      jsonb NOT NULL DEFAULT '{}'::jsonb,  -- e.g. {"Authorization": "Bearer ..."}
  parameters   jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{"name","type","description","required"}]
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

-- Test questions per tenant and the results of each run.
CREATE TABLE IF NOT EXISTS eval_cases (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  question         text NOT NULL,
  expect           text NOT NULL DEFAULT 'answer' CHECK (expect IN ('answer','handoff')),
  must_include     text[] NOT NULL DEFAULT '{}',
  must_not_include text[] NOT NULL DEFAULT '{}',
  expected_source  text,             -- title or id (or its prefix) of the document it should use
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS eval_cases_tenant_idx ON eval_cases(tenant_id);

CREATE TABLE IF NOT EXISTS eval_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  model       text NOT NULL,
  total       integer NOT NULL,
  passed      integer NOT NULL,
  results     jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS eval_runs_tenant_idx ON eval_runs(tenant_id, created_at DESC);

-- Web panel access: only the token hash is stored.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS panel_token_hash text;

-- Metrics by period over the event log.
CREATE INDEX IF NOT EXISTS agent_events_tenant_idx ON agent_events(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS agent_events_conv_idx ON agent_events(tenant_id, conversation_id);

-- Customer messages the bot has not answered yet (to group bursts).
-- Messages that already existed count as handled.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS handled boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS messages_unhandled_idx ON messages(tenant_id, conversation_id) WHERE NOT handled;
