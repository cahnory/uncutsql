SELECT error('t lost rows or links') WHERE (SELECT string_agg(t.id || ':' || t.n || ':' || coalesce(p.id, 0), ',' ORDER BY t.id) FROM t LEFT JOIN p ON p.id = t.p) <> '1:10:1,2:20:2,3:30:0';
-- The parent stays droppable once its child is gone (fact 4).
DROP TABLE t;
DROP TABLE p;
