-- Replyline v0.2: herramientas del agente, evaluaciones, panel web y métricas.

-- Herramientas: llamadas HTTP a la API de la empresa (pedidos, inventario...) que el agente puede usar.
CREATE TABLE IF NOT EXISTS agent_tools (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{1,47}$'),
  description  text NOT NULL,
  method       text NOT NULL DEFAULT 'GET' CHECK (method IN ('GET','POST')),
  url          text NOT NULL,                       -- admite {parametro}, p. ej. https://api.tienda.com/pedidos/{numero}
  headers      jsonb NOT NULL DEFAULT '{}'::jsonb,  -- p. ej. {"Authorization": "Bearer ..."}
  parameters   jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{"name","type","description","required"}]
  active       boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

-- Preguntas de prueba por empresa y resultados de cada corrida.
CREATE TABLE IF NOT EXISTS eval_cases (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  question         text NOT NULL,
  expect           text NOT NULL DEFAULT 'answer' CHECK (expect IN ('answer','handoff')),
  must_include     text[] NOT NULL DEFAULT '{}',
  must_not_include text[] NOT NULL DEFAULT '{}',
  expected_source  text,             -- título o id (o su prefijo) del documento que debería usar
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

-- Acceso al panel web: se guarda solo el hash del token.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS panel_token_hash text;

-- Métricas por periodo sobre el registro de eventos.
CREATE INDEX IF NOT EXISTS agent_events_tenant_idx ON agent_events(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS agent_events_conv_idx ON agent_events(tenant_id, conversation_id);

-- Mensajes del cliente que el bot todavía no ha respondido (para agrupar ráfagas).
-- Los mensajes que ya existían se consideran atendidos.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS handled boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS messages_unhandled_idx ON messages(tenant_id, conversation_id) WHERE NOT handled;
