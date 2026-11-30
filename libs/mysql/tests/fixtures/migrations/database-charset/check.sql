-- Each query returns one row whose `ok` is 1 when the seeded row survived the conversion.
SELECT COUNT(*) = 1 AS ok FROM app.t WHERE id = 1 AND a = 'naïve' AND b = 'abc' AND CHAR_LENGTH(a) = 5;
