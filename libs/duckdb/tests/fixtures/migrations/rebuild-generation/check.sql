SELECT error('t lost rows') WHERE (SELECT string_agg(id || ':' || a || ':' || s, ',' ORDER BY id) FROM t) <> '1:10:x,2:20:y';
SELECT error('g is not computed by the new generation') WHERE (SELECT sum(g) FROM t) <> 90;
