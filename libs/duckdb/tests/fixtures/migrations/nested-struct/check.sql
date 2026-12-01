SELECT error('added field is not NULL') WHERE (SELECT CAST(added AS VARCHAR) FROM s) <> '{''a'': 1, ''b'': NULL}';
SELECT error('removed field is not dropped') WHERE (SELECT CAST(removed AS VARCHAR) FROM s) <> '{''a'': 2}';
SELECT error('reordered fields lost values') WHERE (SELECT CAST(reordered AS VARCHAR) FROM s) <> '{''b'': y, ''a'': 3}';
SELECT error('respelled field lost its value') WHERE (SELECT CAST(respelled AS VARCHAR) FROM s) <> '{''A'': 4}';
SELECT error('list of structs lost values') WHERE (SELECT CAST(items AS VARCHAR) FROM s) <> '[{''a'': 5}, {''a'': 6}]';
SELECT error('indexed table lost values') WHERE (SELECT CAST(removed AS VARCHAR) FROM si) <> '{''a'': 7}';
