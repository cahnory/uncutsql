-- Each query returns one row whose `ok` is 1 when the seeded rows survived.
SELECT COUNT(*) = 1 AS ok FROM t WHERE total = 10 AND b2 = 20 AND c = 'x' AND g = 11;
