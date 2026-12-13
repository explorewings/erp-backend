-- Calendar events of type 'booking' (docs/booking-plan.md §3.4, §9).
-- Created only by the bookings module, one per booking, shown while the
-- booking is partially paid or paid.

ALTER TABLE calendar_events
  ADD COLUMN IF NOT EXISTS booking_id integer REFERENCES bookings(id) ON DELETE CASCADE;

ALTER TABLE calendar_events DROP CONSTRAINT IF EXISTS calendar_events_type_valid;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_type_valid
  CHECK (type IN ('task', 'announcement', 'meeting', 'followup', 'booking'));

ALTER TABLE calendar_events DROP CONSTRAINT IF EXISTS calendar_events_status_by_type;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_status_by_type CHECK (
  (type = 'task' AND status IN ('assigned', 'progress', 'on_review', 'completed', 'on_hold', 'request_cancelation', 'cancelled', 'failed'))
  OR (type IN ('announcement', 'meeting') AND status IN ('scheduled', 'cancelled'))
  OR (type = 'followup' AND status IN ('assigned', 'completed', 'cancelled'))
  OR (type = 'booking' AND status IN ('scheduled', 'cancelled'))
);

-- A booking event carries the booking's assigned staff, which may be NULL.
ALTER TABLE calendar_events DROP CONSTRAINT IF EXISTS calendar_events_assignee_by_type;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_assignee_by_type CHECK (
  (type IN ('task', 'followup') AND assignee_id IS NOT NULL)
  OR (type IN ('announcement', 'meeting') AND assignee_id IS NULL)
  OR (type = 'booking')
);

-- booking_id only on booking events.
ALTER TABLE calendar_events DROP CONSTRAINT IF EXISTS calendar_events_booking_link;
ALTER TABLE calendar_events ADD CONSTRAINT calendar_events_booking_link
  CHECK ((type = 'booking') = (booking_id IS NOT NULL));

-- Exactly one event row per booking (a soft-deleted row is restored, not duplicated).
CREATE UNIQUE INDEX IF NOT EXISTS calendar_events_booking_unique
  ON calendar_events (booking_id) WHERE booking_id IS NOT NULL;
