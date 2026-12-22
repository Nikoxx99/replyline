-- Context tools: called before every AI answer, with their result given to the model. Off for existing tools.
ALTER TABLE agent_tools ADD COLUMN IF NOT EXISTS context boolean NOT NULL DEFAULT false;
