-- Fails with division by zero unless the renamed parent still reads its child.
SELECT 1 / (SELECT count(*) FROM base WHERE id = 2)::integer / (SELECT count(*) FROM base)::integer * 2;
