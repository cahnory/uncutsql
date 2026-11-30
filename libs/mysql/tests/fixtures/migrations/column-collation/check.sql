-- Each query returns one row whose `ok` is 1 when the seeded rows survived and `a` compares
-- case-insensitively.
SELECT COUNT(*) = 2 AS ok FROM t WHERE a = 'ABC';
SELECT COUNT(*) = 1 AS ok FROM t WHERE id = 1 AND BINARY a = 'Abc';
