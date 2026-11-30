-- Fails with division by zero unless the surviving rows are intact.
SELECT 1 / (SELECT count(*) FROM kept WHERE id IN (10, 20))::integer / 2;
