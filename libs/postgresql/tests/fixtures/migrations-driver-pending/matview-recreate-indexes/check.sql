-- Fails unless the recomputed view and its reader hold the rows.
SELECT 1 / (SELECT count(*) FROM popular WHERE category = 'a')::integer;
SELECT 1 / (SELECT count(*) FROM by_category WHERE best = 2)::integer;
