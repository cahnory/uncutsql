-- Each query returns one row whose `ok` is 1 when the seeded rows survived.
SELECT COUNT(*) = 1 AS ok FROM t JOIN p ON p.id = t.y;
