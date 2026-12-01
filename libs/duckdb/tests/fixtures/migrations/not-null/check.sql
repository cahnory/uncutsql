SELECT error('t lost rows') WHERE (SELECT sum(a + b) FROM t) <> 330;
SELECT error('ti lost rows') WHERE (SELECT sum(a + b) FROM ti) <> 330;
INSERT INTO t (id, a) VALUES (3, 30);
INSERT INTO ti (id, a) VALUES (3, 30);
