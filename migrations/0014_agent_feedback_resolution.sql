ALTER TABLE agent_feedback
  ADD COLUMN status TEXT NOT NULL DEFAULT 'open'
  CHECK (status IN ('open', 'addressed', 'verified'));
ALTER TABLE agent_feedback ADD COLUMN resolution TEXT;
ALTER TABLE agent_feedback ADD COLUMN pull_request_url TEXT;
ALTER TABLE agent_feedback ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';

UPDATE agent_feedback SET updated_at = created_at WHERE updated_at = '';

UPDATE agent_feedback
SET status = 'addressed',
    resolution = CASE
      WHEN id = 'feedback_ab250751f3044d0a' THEN 'Carried validation drafts across agent runs so pending findings remain actionable.'
      WHEN id = 'feedback_b79c00e9628f4bdf' THEN 'Preserved authenticated discovery state for recorded validation.'
      ELSE 'Made agent reporting failures actionable with clearer recovery and cleanup behavior.'
    END,
    pull_request_url = CASE
      WHEN id = 'feedback_ab250751f3044d0a' THEN 'https://github.com/SynclyUS/bugspray/pull/59'
      WHEN id = 'feedback_b79c00e9628f4bdf' THEN 'https://github.com/SynclyUS/bugspray/pull/127'
      ELSE 'https://github.com/SynclyUS/bugspray/pull/118'
    END,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id IN (
  'feedback_73c5859143c445b2',
  'feedback_ab250751f3044d0a',
  'feedback_b9fc1f8175314811',
  'feedback_19f7cb2552a64431',
  'feedback_0cb4cdd7659f4ac0',
  'feedback_868e127b554e4be8',
  'feedback_b79c00e9628f4bdf'
);
