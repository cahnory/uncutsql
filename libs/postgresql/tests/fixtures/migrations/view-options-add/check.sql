-- Fails with division by zero unless the views still read the rows.
SELECT 1 / (SELECT count(*) FROM names WHERE id = 2)::integer;
SELECT 1 / (SELECT count(*) FROM priced WHERE id = 1)::integer;
