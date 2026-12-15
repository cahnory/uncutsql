-- Fails with division by zero unless the typed table's column was renamed with the attribute.
SELECT 1 / (SELECT count(*) FROM spot WHERE name = 'a')::integer;
