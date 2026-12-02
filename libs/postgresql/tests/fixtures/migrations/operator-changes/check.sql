-- Fails with division by zero unless the rows survived and the new view reads them.
SELECT 1 / (SELECT count(*) FROM doc)::integer / 2;
SELECT 1 / (SELECT count(*) FROM tagged WHERE id = 1)::integer;
-- The check uses the new operator.
SELECT 1 / (SELECT count(*) FROM pg_constraint WHERE conname = 'doc_name' AND pg_get_constraintdef(oid) LIKE '%~*%')::integer;
