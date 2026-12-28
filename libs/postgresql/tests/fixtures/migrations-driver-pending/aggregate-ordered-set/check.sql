SELECT 1 / (new_oset() WITHIN GROUP (ORDER BY x) = 6)::integer FROM (VALUES (1), (2), (3)) v (x);
