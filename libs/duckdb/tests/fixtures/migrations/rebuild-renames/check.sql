SELECT error('d lost rows or links') WHERE (SELECT string_agg(d.id || ':' || p.id, ',' ORDER BY d.id) FROM d JOIN p ON p.id = d.p) <> '10:1,20:2';
SELECT error('e lost rows or links') WHERE (SELECT string_agg(e.id || ':' || r.id, ',' ORDER BY e.id) FROM e JOIN r ON r.id = e.q) <> '30:3,40:4';
-- The renamed child was rebuilt, not renamed, so its parent stays droppable (fact 4).
DROP TABLE d;
DROP TABLE p;
DROP TABLE e;
DROP TABLE r;
