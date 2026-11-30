-- Each query returns one row whose `ok` is 1 when the seeded rows survived.
SELECT COUNT(*) = 2 AS ok FROM t;
SELECT COUNT(*) = 2 AS ok FROM n;
SELECT COUNT(*) = 1 AS ok FROM d WHERE a = 1 AND b = 1;
