SELECT error('added ENUM value lost values') WHERE (SELECT string_agg(CAST(grown AS VARCHAR), ',' ORDER BY id) FROM e) <> 'b,a' OR (SELECT typeof(grown) FROM e LIMIT 1) <> 'ENUM(''a'', ''b'', ''c'')';
SELECT error('removed ENUM value lost values') WHERE (SELECT CAST(shrunk AS VARCHAR) FROM e WHERE id = 1) <> 'a' OR (SELECT shrunk FROM e WHERE id = 2) IS NOT NULL;
SELECT error('added UNION member lost values') WHERE (SELECT union_tag(v) FROM u) <> 'n' OR (SELECT union_extract(v, 'n') FROM u) <> 10;
