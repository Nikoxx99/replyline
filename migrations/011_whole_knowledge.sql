-- Small knowledge bases go whole into every answer. Tenants that already exist keep searching until someone turns it on.
UPDATE tenants SET settings = settings || '{"whole_knowledge_bytes": 0}'::jsonb WHERE NOT settings ? 'whole_knowledge_bytes';
