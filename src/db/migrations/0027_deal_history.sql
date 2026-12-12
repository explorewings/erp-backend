-- WI-4: deal history + remarks, kept in the client activity log.
-- One log, two views: the client's History shows every row, a deal's History
-- shows the rows with its deal_id.

-- deal_id has no foreign key on purpose: rows must outlive the deal, so a
-- deleted deal's whole trail stays in the client's history.
ALTER TABLE client_activity_log
  ADD COLUMN IF NOT EXISTS deal_id integer,
  ADD COLUMN IF NOT EXISTS actor_name text;

COMMENT ON COLUMN client_activity_log.deal_id IS 'crm_deals.id this entry belongs to; not a foreign key, kept after the deal is deleted';
COMMENT ON COLUMN client_activity_log.actor_name IS 'Username when the entry was written, so deleted users still show';

ALTER TABLE client_activity_log
  DROP CONSTRAINT IF EXISTS client_activity_action_valid;
ALTER TABLE client_activity_log
  ADD CONSTRAINT client_activity_action_valid CHECK (action IN (
    'created', 'updated', 'added_to_pipeline',
    'stage_changed', 'assignment_changed', 'pipeline_changed',
    'removed_from_pipeline', 'remark_added'
  ));

CREATE INDEX IF NOT EXISTS client_activity_log_deal_idx
  ON client_activity_log (deal_id, created_at DESC, id DESC)
  WHERE deal_id IS NOT NULL;

UPDATE client_activity_log AS log
SET actor_name = users.username
FROM users
WHERE users.id = log.actor_id AND log.actor_name IS NULL;

-- Existing deals: link the newest "added" entry of the same client + pipeline.
UPDATE client_activity_log AS log
SET deal_id = match.deal_id
FROM (
  SELECT DISTINCT ON (deal.id) deal.id AS deal_id, entry.id AS log_id
  FROM crm_deals AS deal
  JOIN client_activity_log AS entry
    ON entry.client_id = deal.client_id
   AND entry.action = 'added_to_pipeline'
   AND entry.meta->>'pipelineId' = deal.pipeline_id::text
  ORDER BY deal.id, entry.created_at DESC, entry.id DESC
) AS match
WHERE log.id = match.log_id AND log.deal_id IS NULL;

-- Deals with no such entry get one, so every deal's history starts somewhere.
INSERT INTO client_activity_log (client_id, deal_id, actor_id, actor_name, action, meta, created_at)
SELECT
  deal.client_id, deal.id, deal.created_by, users.username, 'added_to_pipeline',
  jsonb_build_object('pipelineId', deal.pipeline_id, 'pipelineName', pipeline.name, 'backfilled', true),
  deal.created_at
FROM crm_deals AS deal
JOIN crm_pipelines AS pipeline ON pipeline.id = deal.pipeline_id
LEFT JOIN users ON users.id = deal.created_by
WHERE NOT EXISTS (SELECT 1 FROM client_activity_log AS log WHERE log.deal_id = deal.id);
