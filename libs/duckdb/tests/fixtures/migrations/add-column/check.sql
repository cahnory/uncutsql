SELECT error('t lost rows or defaults') WHERE (SELECT count(*) FROM t WHERE b = 7 AND c = 'x' AND u IS NULL AND a IS NOT NULL) <> 2;
SELECT error('tl lost rows or defaults') WHERE (SELECT count(*) FROM tl WHERE b = 7 AND a IS NOT NULL) <> 2;
SELECT error('ti lost rows or defaults') WHERE (SELECT count(*) FROM ti WHERE b = 7 AND c = 'x' AND a IS NOT NULL) <> 2;
INSERT INTO t (id, a, u) VALUES (3, 'three', 1);
