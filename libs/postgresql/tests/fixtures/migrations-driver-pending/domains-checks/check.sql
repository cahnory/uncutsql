-- Fails with division by zero unless the rows survived.
SELECT 1 / (SELECT count(*) FROM t WHERE n = 20)::integer;
