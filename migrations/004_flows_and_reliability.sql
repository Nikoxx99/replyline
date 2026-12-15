-- Replyline v0.4: durable turns, menu flows and Chatwoot-native routing.

-- One pending turn per conversation. A customer message creates or postpones it (burst grouping);
-- a worker claims it with a lease, so a crash or a restart never leaves a customer without an answer.
CREATE TABLE IF NOT EXISTS turn_jobs (
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id  integer NOT NULL,
  run_at           timestamptz NOT NULL,
  version          integer NOT NULL DEFAULT 0,      -- bumped by every new message; the claim checks it
  locked_until     timestamptz,
  attempts         integer NOT NULL DEFAULT 0,
  last_error       text,
  context          jsonb NOT NULL DEFAULT '{}'::jsonb,   -- inbox, channel, contact and labels from the latest webhook
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id)
);
CREATE INDEX IF NOT EXISTS turn_jobs_due_idx ON turn_jobs(run_at);

-- Menu flows (deterministic chatbots): one JSON definition per flow, validated by the application.
CREATE TABLE IF NOT EXISTS flows (
  tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  flow_id      text NOT NULL CHECK (flow_id ~ '^[a-z0-9][a-z0-9_-]{0,47}$'),
  definition   jsonb NOT NULL,
  active       boolean NOT NULL DEFAULT true,
  version      integer NOT NULL DEFAULT 1,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, flow_id)
);

-- Where each conversation is inside a flow, and what it captured.
CREATE TABLE IF NOT EXISTS flow_sessions (
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  conversation_id  integer NOT NULL,
  flow_id          text NOT NULL,
  node             text NOT NULL,
  mode             text NOT NULL DEFAULT 'flow' CHECK (mode IN ('flow', 'agent')),
  vars             jsonb NOT NULL DEFAULT '{}'::jsonb,
  retries          integer NOT NULL DEFAULT 0,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id)
);

-- Attachments not converted to text yet: the turn transcribes or describes them, so a crash
-- between the webhook and the transcription never loses a voice note.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachments jsonb;

-- Secret Chatwoot uses to sign the bot's webhooks (X-Chatwoot-Signature, Chatwoot 4.13+). Encrypted (pq1).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS chatwoot_hmac_secret text;

-- HTTP API channel: any app talks to Replyline without Chatwoot.
-- Only the hash of each tenant's API key is stored.
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS api_key_hash text;

-- Conversations of channels other than Chatwoot. Their internal ids are negative, so they never
-- collide with Chatwoot conversation ids (always positive) in messages, events and sessions.
CREATE SEQUENCE IF NOT EXISTS channel_conversation_seq;
CREATE TABLE IF NOT EXISTS channel_conversations (
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel          text NOT NULL,
  external_id      text NOT NULL,
  conversation_id  integer NOT NULL DEFAULT -nextval('channel_conversation_seq'),
  status           text NOT NULL DEFAULT 'bot' CHECK (status IN ('bot', 'human', 'resolved')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, channel, external_id),
  UNIQUE (tenant_id, conversation_id)
);

-- Message ids sent by other channels (strings), to ignore repeats.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS external_id text;
CREATE UNIQUE INDEX IF NOT EXISTS messages_external_idx ON messages(tenant_id, conversation_id, external_id) WHERE external_id IS NOT NULL;
