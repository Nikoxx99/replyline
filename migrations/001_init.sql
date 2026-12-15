-- Mostrador: esquema inicial.
-- {{EMBEDDING_DIM}} se reemplaza al migrar con el valor de EMBEDDING_DIM (por defecto 1536).

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Una fila por empresa (tenant). Todo lo demás cuelga de aquí.
CREATE TABLE IF NOT EXISTS tenants (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug             text NOT NULL UNIQUE,
  name             text NOT NULL,
  chatwoot_url     text,
  chatwoot_account_id integer,
  chatwoot_bot_token text,          -- token del Agent Bot en Chatwoot
  webhook_secret   text NOT NULL DEFAULT encode(gen_random_bytes(18), 'hex'),
  system_prompt    text,            -- personalidad e instrucciones propias de la empresa
  settings         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Documentos de conocimiento: lo que se carga, se edita y se borra desde el CLI.
CREATE TABLE IF NOT EXISTS documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title       text NOT NULL,
  content     text NOT NULL,
  source      text NOT NULL DEFAULT 'manual',   -- manual | file | faq
  source_ref  text,                             -- ruta del archivo o id de la FAQ
  tags        text[] NOT NULL DEFAULT '{}',
  active      boolean NOT NULL DEFAULT true,
  version     integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documents_tenant_idx ON documents(tenant_id);

-- Fragmentos con su vector. Se regeneran cada vez que cambia el documento.
CREATE TABLE IF NOT EXISTS chunks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  position    integer NOT NULL,
  content     text NOT NULL,
  embedding   vector({{EMBEDDING_DIM}}) NOT NULL,
  tsv         tsvector GENERATED ALWAYS AS (to_tsvector('spanish', content)) STORED
);
CREATE INDEX IF NOT EXISTS chunks_tenant_idx ON chunks(tenant_id);
CREATE INDEX IF NOT EXISTS chunks_embedding_idx ON chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS chunks_tsv_idx ON chunks USING gin (tsv);

-- Copia local de las conversaciones de Chatwoot, para responder con contexto y aprender.
CREATE TABLE IF NOT EXISTS messages (
  id                bigserial PRIMARY KEY,
  tenant_id         uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id   integer NOT NULL,
  chatwoot_message_id integer,
  role              text NOT NULL,   -- customer | bot | human
  content           text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, chatwoot_message_id)
);
CREATE INDEX IF NOT EXISTS messages_conv_idx ON messages(tenant_id, conversation_id, created_at);

-- Preguntas frecuentes aprendidas de los chats. Esperan aprobación humana antes de entrar al RAG.
CREATE TABLE IF NOT EXISTS learned_faqs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id integer,
  question        text NOT NULL,
  answer          text NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  document_id     uuid REFERENCES documents(id) ON DELETE SET NULL,
  reviewed_by     text,
  reviewed_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS learned_faqs_status_idx ON learned_faqs(tenant_id, status);

-- Registro de lo que hizo el agente: útil para auditar y medir.
CREATE TABLE IF NOT EXISTS agent_events (
  id              bigserial PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id integer,
  kind            text NOT NULL,     -- answered | handoff | learned | error
  detail          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name       text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
