-- Fails with division by zero unless the renamed attribute kept its values.
SELECT 1 / (SELECT count(*) FROM shape WHERE (at).name = 'a')::integer;
