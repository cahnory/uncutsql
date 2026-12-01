SELECT error('rows or links were lost') WHERE (SELECT string_agg(c.id || ':' || p.label, ',' ORDER BY c.id) FROM c JOIN p ON p.id = c.p) <> '10:one,20:two,30:two';
SELECT error('p.id is not retyped') WHERE (SELECT typeof(id) FROM p LIMIT 1) <> 'BIGINT';
-- The parent stays droppable once its child is gone (fact 4).
DROP TABLE c;
DROP TABLE p;
