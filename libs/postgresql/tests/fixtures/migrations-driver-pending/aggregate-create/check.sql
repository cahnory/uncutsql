SELECT 1 / (total(x) = 6)::integer FROM (VALUES (1), (2), (3)) v (x);
