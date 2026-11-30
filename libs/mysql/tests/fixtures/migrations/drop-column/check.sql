-- Each query returns one row whose `ok` is 1 when the seeded rows survived.
SELECT COUNT(*) = 1 AS ok FROM t WHERE a = 1 AND c = 3 AND h = 4;
