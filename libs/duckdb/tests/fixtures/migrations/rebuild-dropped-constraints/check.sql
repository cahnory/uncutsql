SELECT error('t lost rows') WHERE (SELECT string_agg(id || ':' || code || ':' || n || ':' || p, ',' ORDER BY id) FROM t) <> '1:a:10:1,2:b:20:2';
-- The dropped key, UNIQUE, CHECK and foreign key no longer hold.
INSERT INTO t VALUES (1, 'a', -1, 9);
SELECT error('t refused rows') WHERE (SELECT count(*) FROM t) <> 3;
-- The parent no longer has a referencing table (fact 4).
DROP TABLE p;
