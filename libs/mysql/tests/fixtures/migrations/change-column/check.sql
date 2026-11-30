-- Each query returns one row whose `ok` is 1 when the seeded rows survived: `st` keeps its
-- stored value, `p` and `g` are computed again.
SELECT COUNT(*) = 1 AS ok FROM t
  WHERE n = 5 AND s = 'short' AND r = 7 AND d = 1 AND e = 2 AND g = 7 AND st = 10 AND p = 3;
SELECT COUNT(*) = 2 AS ok FROM seq WHERE id IN (1, 2);
