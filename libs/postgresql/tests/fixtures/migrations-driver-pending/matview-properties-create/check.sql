-- Fails unless the view is populated.
SELECT 1 / (SELECT count(*) FROM by_category WHERE category = 'a')::integer;
