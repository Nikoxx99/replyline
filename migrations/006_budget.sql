-- Model spending per tenant and day (UTC), so a business can cap what its AI costs each month.
-- Idempotent. Tenants without a budget keep working exactly as before; usage is only recorded.

CREATE TABLE IF NOT EXISTS llm_usage (
  tenant_id        uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day              date NOT NULL,
  calls            integer NOT NULL DEFAULT 0,
  input_tokens     bigint NOT NULL DEFAULT 0,
  output_tokens    bigint NOT NULL DEFAULT 0,
  embedding_tokens bigint NOT NULL DEFAULT 0,
  cost_micros      bigint NOT NULL DEFAULT 0,   -- USD millionths, at the prices set when the call happened
  PRIMARY KEY (tenant_id, day)
);
