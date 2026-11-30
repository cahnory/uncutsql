-- Fails with division by zero unless the seeded rows survived.
SELECT 1 / (SELECT count(*) FROM existing WHERE label IN ('one', 'two'))::integer / 2;
SELECT 1 / (SELECT count(*) FROM labels)::integer;
