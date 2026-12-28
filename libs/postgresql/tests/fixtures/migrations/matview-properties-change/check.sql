-- Fails unless the view keeps its rows: it is changed in place, not recomputed.
SELECT 1 / (SELECT count(*) FROM by_category WHERE category = 'b' AND total = 1)::integer;
