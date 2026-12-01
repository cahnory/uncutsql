SELECT error('t lost rows') WHERE (SELECT sum(a2 + g + b2) FROM t) <> 362;
SELECT error('ti lost rows') WHERE (SELECT sum(a2 + g + b2) FROM ti) <> 362;
INSERT INTO ti (id, a2) VALUES (3, 30);
SELECT error('the default of b2 is not applied') WHERE (SELECT b2 FROM ti WHERE id = 3) <> 5;
