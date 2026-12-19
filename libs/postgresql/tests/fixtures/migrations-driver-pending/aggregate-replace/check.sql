SELECT 1 / (total(x) = 16)::integer FROM (VALUES (1), (2), (3)) v (x);
