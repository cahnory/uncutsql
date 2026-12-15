-- Fails with division by zero unless the kept attributes survived in the rows.
SELECT 1 / (SELECT count(*) FROM shape WHERE (at).x = 1 AND (at).y = 2)::integer;
SELECT 1 / (SELECT count(*) FROM shape WHERE (at).x = 3 AND (at).y = 4)::integer;
