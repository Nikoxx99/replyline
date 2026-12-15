-- Replyline performance indexes for multi-tenant search, conversation turns, bursts and metrics.
-- Idempotent: safe to run on fresh and existing databases.

-- Document lookups by tenant + active flag (used in hybrid search join), updated_at (list) and source_ref (upsert).
CREATE INDEX IF NOT EXISTS documents_tenant_active_id_idx
  ON documents(tenant_id, id) WHERE active;
CREATE INDEX IF NOT EXISTS documents_tenant_updated_idx
  ON documents(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS documents_tenant_source_ref_idx
  ON documents(tenant_id, source, source_ref) WHERE source_ref IS NOT NULL;

-- Chunk lookups by document (delete/reindex, chunk counts, FK cascade) and tenant+document.
CREATE INDEX IF NOT EXISTS chunks_tenant_doc_idx
  ON chunks(tenant_id, document_id);
CREATE INDEX IF NOT EXISTS chunks_document_idx
  ON chunks(document_id);

-- Tenant-scoped GIN full-text search index (requires standard btree_gin contrib extension).
-- Wrapped so environments without btree_gin keep working with the existing chunks_tsv_idx.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS btree_gin;
  CREATE INDEX IF NOT EXISTS chunks_tenant_tsv_idx
    ON chunks USING gin (tenant_id, tsv);
EXCEPTION
  WHEN undefined_file OR insufficient_privilege OR feature_not_supported THEN
    NULL;
END
$$;

-- Conversation history & burst lookups ordered by id DESC (avoids sort in withConversationTurn & lastCustomerMessageId).
CREATE INDEX IF NOT EXISTS messages_tenant_conv_id_idx
  ON messages(tenant_id, conversation_id, id DESC);
CREATE INDEX IF NOT EXISTS messages_tenant_conv_role_id_idx
  ON messages(tenant_id, conversation_id, role, id DESC);

-- Active tool lookup per tenant on every agent turn.
CREATE INDEX IF NOT EXISTS agent_tools_tenant_active_name_idx
  ON agent_tools(tenant_id, name) WHERE active;

-- Metrics & audit queries filtered by tenant + kind + time or conversation.
CREATE INDEX IF NOT EXISTS agent_events_tenant_kind_created_idx
  ON agent_events(tenant_id, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_events_tenant_conv_kind_idx
  ON agent_events(tenant_id, conversation_id, kind);

-- Pending/approved FAQ listings ordered by creation time.
CREATE INDEX IF NOT EXISTS learned_faqs_tenant_status_created_idx
  ON learned_faqs(tenant_id, status, created_at);
