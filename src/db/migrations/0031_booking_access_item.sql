-- Bookings menu (docs/booking-plan.md §4). No grants: menus are granted
-- explicitly in Settings → Permissions (0017_explicit_menu_grants.sql).

UPDATE access_items SET display_order = 8 WHERE code = 'menu:settings';
UPDATE access_items SET display_order = 7 WHERE code = 'menu:reports';
UPDATE access_items SET display_order = 6 WHERE code = 'menu:packages';
UPDATE access_items SET display_order = 5 WHERE code = 'menu:resorts';

INSERT INTO access_items (code, type, name, description, display_order)
VALUES ('menu:bookings', 'menu', 'Bookings', 'Trips booked for clients.', 4)
ON CONFLICT (code) DO NOTHING;
