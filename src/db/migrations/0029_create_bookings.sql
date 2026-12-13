-- Bookings v1 (docs/booking-plan.md §3): one client, one trip (resort or package),
-- payments with invoice id or receipt, and a full activity log.

CREATE SEQUENCE IF NOT EXISTS booking_number_seq;

CREATE TABLE IF NOT EXISTS bookings (
  id serial PRIMARY KEY,
  booking_number text NOT NULL,
  trip_type text NOT NULL,
  trip_title text NOT NULL,
  resort_id integer REFERENCES resorts(id) ON DELETE SET NULL,
  package_id integer REFERENCES tour_packages(id) ON DELETE SET NULL,
  client_id integer NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
  assigned_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending',
  payment_status text NOT NULL DEFAULT 'unpaid',
  travel_start date NOT NULL,
  travel_end date NOT NULL,
  nights integer NOT NULL DEFAULT 1,
  members integer NOT NULL DEFAULT 1,
  unit_price numeric(12, 2),
  total_amount numeric(12, 2) NOT NULL DEFAULT 0,
  total_overridden boolean NOT NULL DEFAULT false,
  notes text,
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason text,
  version integer NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT bookings_number_unique UNIQUE (booking_number),
  CONSTRAINT bookings_trip_type_valid CHECK (trip_type IN ('resort', 'package')),
  CONSTRAINT bookings_trip_title_not_empty CHECK (BTRIM(trip_title) <> ''),
  CONSTRAINT bookings_status_valid CHECK (status IN ('pending', 'confirmed', 'cancelled')),
  CONSTRAINT bookings_payment_status_valid CHECK (payment_status IN ('unpaid', 'partially_paid', 'paid')),
  CONSTRAINT bookings_dates_ordered CHECK (travel_end >= travel_start),
  CONSTRAINT bookings_nights_positive CHECK (nights >= 1),
  CONSTRAINT bookings_members_range CHECK (members BETWEEN 1 AND 500),
  CONSTRAINT bookings_unit_price_positive CHECK (unit_price IS NULL OR unit_price >= 0),
  CONSTRAINT bookings_total_positive CHECK (total_amount >= 0),
  CONSTRAINT bookings_notes_length CHECK (notes IS NULL OR char_length(notes) <= 4000),
  -- One-way: ON DELETE SET NULL must be able to clear a catalogue reference.
  CONSTRAINT bookings_resort_matches_type CHECK (resort_id IS NULL OR trip_type = 'resort'),
  CONSTRAINT bookings_package_matches_type CHECK (package_id IS NULL OR trip_type = 'package'),
  CONSTRAINT bookings_confirmed_has_time CHECK (status <> 'confirmed' OR confirmed_at IS NOT NULL),
  CONSTRAINT bookings_cancelled_complete CHECK (
    status <> 'cancelled' OR (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL)
  ),
  CONSTRAINT bookings_not_cancelled_clean CHECK (
    status = 'cancelled' OR (cancelled_at IS NULL AND cancelled_by IS NULL AND cancel_reason IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS bookings_client_idx ON bookings (client_id);
CREATE INDEX IF NOT EXISTS bookings_status_idx ON bookings (status);
CREATE INDEX IF NOT EXISTS bookings_payment_status_idx ON bookings (payment_status);
CREATE INDEX IF NOT EXISTS bookings_assigned_user_idx ON bookings (assigned_user_id);
CREATE INDEX IF NOT EXISTS bookings_travel_idx ON bookings (travel_start, travel_end);
CREATE INDEX IF NOT EXISTS bookings_created_at_idx ON bookings (created_at);

CREATE TABLE IF NOT EXISTS booking_payments (
  id serial PRIMARY KEY,
  booking_id integer NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  amount numeric(12, 2) NOT NULL,
  invoice_id text,
  receipt_key text,
  receipt_name text,
  receipt_content_type text,
  receipt_size integer,
  note text,
  paid_at date NOT NULL,
  recorded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  recorded_by_name text,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT booking_payments_amount_positive CHECK (amount > 0),
  CONSTRAINT booking_payments_invoice_or_receipt CHECK (invoice_id IS NOT NULL OR receipt_key IS NOT NULL),
  CONSTRAINT booking_payments_invoice_length CHECK (invoice_id IS NULL OR char_length(invoice_id) <= 200),
  CONSTRAINT booking_payments_note_length CHECK (note IS NULL OR char_length(note) <= 1000),
  CONSTRAINT booking_payments_receipt_size_positive CHECK (receipt_size IS NULL OR receipt_size >= 0)
);

CREATE INDEX IF NOT EXISTS booking_payments_booking_idx ON booking_payments (booking_id, paid_at);

CREATE TABLE IF NOT EXISTS booking_activity_log (
  id serial PRIMARY KEY,
  booking_id integer NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_name text,
  action text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT booking_activity_action_valid CHECK (action IN (
    'created', 'updated', 'client_changed', 'trip_changed',
    'status_changed', 'payment_status_changed', 'assigned',
    'payment_added', 'payment_removed',
    'calendar_added', 'calendar_removed', 'calendar_updated'
  ))
);

CREATE INDEX IF NOT EXISTS booking_activity_log_booking_idx
  ON booking_activity_log (booking_id, created_at DESC, id DESC);
