-- Fails with division by zero unless the rows survived and the new views read them.
SELECT 1 / (SELECT count(*) FROM item)::integer / 3;
SELECT 1 / (SELECT count(*) FROM expensive WHERE id = 2)::integer;
SELECT 1 / (SELECT count(*) FROM cheap WHERE id = 1)::integer;
