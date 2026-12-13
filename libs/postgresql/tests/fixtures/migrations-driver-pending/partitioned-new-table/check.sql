-- Fails with division by zero unless the seeded row survived.
SELECT 1 / (SELECT count(*) FROM events WHERE id = 1)::integer;
