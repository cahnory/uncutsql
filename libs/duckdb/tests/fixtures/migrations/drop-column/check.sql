SELECT error('t lost rows') WHERE (SELECT sum(id * b) FROM t) <> 50;
SELECT error('ti lost rows') WHERE (SELECT sum(id * b) FROM ti) <> 50;
