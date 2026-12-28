-- A correction may address more than one pattern. Keep the last proposal for each.
CREATE TABLE IF NOT EXISTS learn_pattern_proposals (
  tenant_id uuid NOT NULL,
  pattern_id text NOT NULL,
  proposal_id uuid NOT NULL,
  PRIMARY KEY (tenant_id,pattern_id),
  FOREIGN KEY (tenant_id,proposal_id) REFERENCES learn_proposals(tenant_id,id) ON DELETE CASCADE
);
