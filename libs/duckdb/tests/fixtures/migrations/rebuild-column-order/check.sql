SELECT error('t lost rows') WHERE (SELECT string_agg(id || ':' || a || ':' || b, ',' ORDER BY id) FROM t) <> '1:x:10,2:y:20';
SELECT error('the view does not read the rebuilt table') WHERE (SELECT sum(b) FROM v) <> 30;
