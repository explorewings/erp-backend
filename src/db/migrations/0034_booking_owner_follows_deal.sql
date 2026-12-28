-- A booking made from a CRM deal belongs to the deal's owner (docs/bookings-module.md › Access).
-- From now on the app keeps them in step (src/bookings/booking-deal-owner.ts); this brings
-- existing bookings in line once, with a History entry for each change, and moves their
-- live calendar events to the same person.

WITH changed AS (
  SELECT b.id, b.assigned_user_id AS from_id, d.assigned_user_id AS to_id, d.id AS deal_id
  FROM bookings b
  JOIN crm_deals d ON d.id = b.crm_deal_id
  WHERE b.assigned_user_id IS DISTINCT FROM d.assigned_user_id
),
updated AS (
  UPDATE bookings b
  SET assigned_user_id = c.to_id, version = b.version + 1, updated_at = now()
  FROM changed c
  WHERE b.id = c.id
  RETURNING b.id
)
INSERT INTO booking_activity_log (booking_id, actor_id, actor_name, action, meta)
SELECT
  c.id,
  NULL,
  NULL,
  'assigned',
  jsonb_build_object(
    'system', true,
    'reason', 'backfill',
    'dealId', c.deal_id,
    'fromUserId', c.from_id,
    'fromUsername', fu.username,
    'toUserId', c.to_id,
    'toUsername', tu.username
  )
FROM changed c
JOIN updated u ON u.id = c.id
LEFT JOIN users fu ON fu.id = c.from_id
LEFT JOIN users tu ON tu.id = c.to_id;

UPDATE calendar_events e
SET assignee_id = b.assigned_user_id, version = e.version + 1, updated_at = now()
FROM bookings b
WHERE e.booking_id = b.id
  AND e.deleted_at IS NULL
  AND e.assignee_id IS DISTINCT FROM b.assigned_user_id;
