-- Fails unless the migration populated the materialized views: reading an unpopulated one is an
-- error, and an empty one divides by zero.
SELECT 1 / (SELECT count(*) FROM popular WHERE category = 'a')::integer;
SELECT 1 / (SELECT count(*) FROM cheap WHERE id = 1)::integer;
SELECT 1 / (SELECT count(*) FROM rates WHERE average > 1)::integer;
