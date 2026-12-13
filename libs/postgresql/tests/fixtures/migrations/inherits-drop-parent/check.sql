-- Fails with division by zero unless the child kept its row.
SELECT 1 / (SELECT count(*) FROM child WHERE id = 2)::integer;
