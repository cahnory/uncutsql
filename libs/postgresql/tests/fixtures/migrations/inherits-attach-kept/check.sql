-- Fails with division by zero unless the child's row is now read through the parent.
SELECT 1 / (SELECT count(*) FROM parent WHERE id = 2)::integer;
