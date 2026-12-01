SELECT error('list element type lost values') WHERE (SELECT CAST(l AS VARCHAR) FROM c) <> '[1, 2]' OR (SELECT typeof(l[1]) FROM c) <> 'BIGINT';
SELECT error('map value type lost values') WHERE (SELECT m['k'] FROM c) <> '3';
SELECT error('array to list lost values') WHERE (SELECT CAST(a AS VARCHAR) FROM c) <> '[4, 5]' OR (SELECT typeof(a) FROM c) <> 'INTEGER[]';
SELECT error('list to array lost values') WHERE (SELECT CAST(la AS VARCHAR) FROM c) <> '[6, 7]' OR (SELECT typeof(la) FROM c) <> 'INTEGER[2]';
