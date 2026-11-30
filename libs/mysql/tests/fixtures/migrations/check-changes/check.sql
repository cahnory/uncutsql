-- Each query returns one row whose `ok` is 1 when the seeded rows survived.
SELECT COUNT(*) = 2 AS ok FROM t;
