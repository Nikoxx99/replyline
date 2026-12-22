-- What an answer says when a tool has done its work ("I have registered..."). Null: the answer is not checked.
ALTER TABLE agent_tools ADD COLUMN IF NOT EXISTS claim text;
