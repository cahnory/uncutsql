-- Fails with division by zero unless the seeded row survived.
SELECT 1 / (SELECT count(*) FROM parent WHERE id = 1)::integer;
