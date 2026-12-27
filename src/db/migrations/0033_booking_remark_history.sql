ALTER TABLE booking_activity_log
  DROP CONSTRAINT IF EXISTS booking_activity_action_valid;

ALTER TABLE booking_activity_log
  ADD CONSTRAINT booking_activity_action_valid CHECK (action IN (
    'created', 'updated', 'client_changed', 'trip_changed',
    'status_changed', 'payment_status_changed', 'assigned',
    'payment_added', 'payment_removed', 'remark_added',
    'calendar_added', 'calendar_removed', 'calendar_updated'
  ));
