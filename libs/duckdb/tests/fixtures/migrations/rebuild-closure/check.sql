SELECT error('p lost rows') WHERE (SELECT sum(a) FROM p) <> 30;
SELECT error('c lost rows or links') WHERE (SELECT string_agg(c.id || ':' || p.a, ',' ORDER BY c.id) FROM c JOIN p ON p.id = c.p) <> '1:10,2:10,3:20';
SELECT error('g lost rows or links') WHERE (SELECT string_agg(g.id || ':' || c.p, ',' ORDER BY g.id) FROM g JOIN c ON c.id = g.c) <> '100:1,200:2';
SELECT error('the view does not read the rebuilt table') WHERE (SELECT sum(c) FROM v) <> 4;
-- The self-reference holds rows inserted by a later statement.
INSERT INTO c VALUES (4, 2, 3);
-- Each parent stays droppable once its children are gone (fact 4).
DROP VIEW v;
DROP TABLE g;
DROP TABLE c;
DROP TABLE p;
