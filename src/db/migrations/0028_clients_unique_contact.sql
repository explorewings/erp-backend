-- One person, one client: two clients may not share an email (ignoring case)
-- or a phone number (digits only). The app checks first and reuses or skips
-- the existing client; these indexes keep that true when two people add the
-- same person at the same moment. NULL (no email / no phone) never conflicts.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM clients
    WHERE NULLIF(LOWER(BTRIM(email)), '') IS NOT NULL
    GROUP BY LOWER(BTRIM(email)) HAVING COUNT(*) > 1
  ) OR EXISTS (
    SELECT 1 FROM clients
    WHERE NULLIF(REGEXP_REPLACE(phone_number, '[^0-9]', '', 'g'), '') IS NOT NULL
    GROUP BY REGEXP_REPLACE(phone_number, '[^0-9]', '', 'g') HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Some clients share an email or phone number. Remove the duplicates, then run this migration again.';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS clients_email_key_unique_idx
  ON clients (NULLIF(LOWER(BTRIM(email)), ''));

CREATE UNIQUE INDEX IF NOT EXISTS clients_phone_key_unique_idx
  ON clients (NULLIF(REGEXP_REPLACE(phone_number, '[^0-9]', '', 'g'), ''));
