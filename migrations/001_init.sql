-- Replyline: initial schema.
-- {{EMBEDDING_DIM}} is replaced at migration time with EMBEDDING_DIM (1536 by default).

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- One row per business (tenant). Everything else hangs from here.
CREATE TABLE IF NOT EXISTS tenants (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug             text NOT NULL UNIQUE,
  name             text NOT NULL,
  chatwoot_url     text,
  chatwoot_account_id integer,
  chatwoot_bot_token text,          -- Chatwoot Agent Bot token (encrypted since 003)
  webhook_secret   text NOT NULL DEFAULT encode(gen_random_bytes(18), 'hex'),
  system_prompt    text,            -- the business's own personality and instructions
  settings         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Knowledge documents: what is loaded, edited and deleted from the CLI.
CREATE TABLE IF NOT EXISTS documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title       text NOT NULL,
  content     text NOT NULL,
  source      text NOT NULL DEFAULT 'manual',   -- manual | file | web | faq
  source_ref  text,                             -- file path, URL or FAQ id
  tags        text[] NOT NULL DEFAULT '{}',
  active      boolean NOT NULL DEFAULT true,
  version     integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documents_tenant_idx ON documents(tenant_id);

-- Chunks with their vector. Regenerated every time the document changes.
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

-- Local copy of Chatwoot conversations, to answer with context and to learn.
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

-- FAQs learned from chats. They wait for human approval before entering the knowledge base.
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

-- Log of what the agent did: for auditing and metrics.
CREATE TABLE IF NOT EXISTS agent_events (
  id              bigserial PRIMARY KEY,
  tenant_id       uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id integer,
  kind            text NOT NULL,     -- answered | handoff | resolved | media | learned | error
  detail          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name       text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
