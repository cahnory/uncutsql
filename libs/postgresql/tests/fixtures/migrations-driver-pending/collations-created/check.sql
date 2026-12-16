-- Fails with division by zero unless the seeded rows survived.
SELECT 1 / (SELECT count(*) FROM t WHERE label IN ('one', 'two'))::integer / 2;
