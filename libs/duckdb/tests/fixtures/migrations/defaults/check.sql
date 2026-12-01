INSERT INTO t (id) VALUES (2);
INSERT INTO ti (id) VALUES (2);
SELECT error('t lost rows or defaults') WHERE (SELECT count(*) FROM t WHERE id = 1 AND a = 10 AND b = 1 AND c = 'old') <> 1 OR (SELECT count(*) FROM t WHERE id = 2 AND a = 42 AND b IS NULL AND c = 'it''s new') <> 1;
SELECT error('ti lost rows or defaults') WHERE (SELECT count(*) FROM ti WHERE id = 1 AND a = 10 AND b = 1 AND c = 'old') <> 1 OR (SELECT count(*) FROM ti WHERE id = 2 AND a = 42 AND b IS NULL AND c = 'it''s new') <> 1;
