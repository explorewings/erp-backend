-- Bookings created from a CRM deal (docs/booking-plan.md §18). The link is
-- optional and cleared if the deal is deleted; the booking stays.

ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS crm_deal_id integer REFERENCES crm_deals(id) ON DELETE SET NULL;

COMMENT ON COLUMN bookings.crm_deal_id IS 'CRM deal the booking was created from; null when made on the Bookings page or the deal was deleted';

CREATE INDEX IF NOT EXISTS bookings_crm_deal_idx
  ON bookings (crm_deal_id, created_at DESC)
  WHERE crm_deal_id IS NOT NULL;

-- The deal's (and client's) history gets a "Booking created" entry.
ALTER TABLE client_activity_log
  DROP CONSTRAINT IF EXISTS client_activity_action_valid;
ALTER TABLE client_activity_log
  ADD CONSTRAINT client_activity_action_valid CHECK (action IN (
    'created', 'updated', 'added_to_pipeline',
    'stage_changed', 'assignment_changed', 'pipeline_changed',
    'removed_from_pipeline', 'remark_added', 'booking_created'
  ));
