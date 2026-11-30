-- Fails with division by zero unless the seeded rows survived.
SELECT 1 / (SELECT count(*) FROM event)::integer / 2;
