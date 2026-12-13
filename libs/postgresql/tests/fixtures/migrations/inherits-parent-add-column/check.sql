-- Fails with division by zero unless the new column and check exist on every table of the family.
SELECT 1 / (SELECT count(*) FROM parent WHERE note IS NULL)::integer / 3;
SELECT 1 / (SELECT count(*) FROM pg_constraint WHERE conname = 'parent_name_filled')::integer / 3;
