-- Each query returns one row whose `ok` is 1 when the seeded rows survived.
SELECT COUNT(*) = 1 AS ok FROM t WHERE a = 10 AND b = 20 AND c = 30 AND d = 40 AND e = 50 AND f = 60;
