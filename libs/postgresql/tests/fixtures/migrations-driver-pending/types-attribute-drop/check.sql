-- Fails with division by zero unless the kept attribute survived.
SELECT 1 / (SELECT count(*) FROM shape WHERE (at).x = 1)::integer;
