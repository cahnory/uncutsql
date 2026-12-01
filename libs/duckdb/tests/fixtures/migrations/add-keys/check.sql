SELECT error('t lost rows') WHERE (SELECT sum(id * b) FROM t) <> 500;
INSERT INTO t VALUES (3, 30, 300);
