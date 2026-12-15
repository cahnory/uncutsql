-- Fails with division by zero unless the rows survived the rename.
SELECT 1 / (SELECT count(*) FROM shape WHERE (at).y = 2)::integer;
