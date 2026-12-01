SELECT error('t lost rows') WHERE (SELECT sum(n) FROM t) <> 30 OR (SELECT string_agg(label, ',' ORDER BY id) FROM t) <> '100,200';
SELECT error('ti lost rows') WHERE (SELECT sum(n) FROM ti) <> 30 OR (SELECT string_agg(label, ',' ORDER BY id) FROM ti) <> '100,200';
SELECT error('the view does not read the new type') WHERE (SELECT typeof(label) FROM labels LIMIT 1) <> 'VARCHAR';
