-- Fails with division by zero unless the seeded values survived under the new names.
SELECT 1 / (SELECT count(*) FROM person WHERE given = 'Ada' AND family = 'Lovelace' AND age = 36)::integer;
SELECT 1 / (SELECT count(*) FROM adults)::integer / 2;
