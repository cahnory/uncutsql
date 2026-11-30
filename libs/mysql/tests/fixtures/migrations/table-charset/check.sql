-- Each query returns one row whose `ok` is 1 when the seeded rows survived the conversion.
SELECT COUNT(*) = 1 AS ok FROM t
  WHERE id = 1 AND a = 'café' AND b = 'crème brûlée' AND c = 'plain' AND CHAR_LENGTH(a) = 4;
SELECT COUNT(*) = 1 AS ok FROM t WHERE id = 2 AND a IS NULL AND b = '' AND c = 'x';
