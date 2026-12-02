-- Fails with division by zero unless the views read the surviving rows: only ann is a buyer.
SELECT 1 / (SELECT count(*) FROM buyers WHERE name = 'ann')::integer;
SELECT 1 / (SELECT buyers FROM counts WHERE buyers = 1)::integer;
