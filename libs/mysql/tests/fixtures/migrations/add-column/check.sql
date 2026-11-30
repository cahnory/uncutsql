-- Each query returns one row whose `ok` is 1 when the seeded rows survived. The recreated view
-- `v` has the added columns.
SELECT COUNT(*) = 1 AS ok FROM v WHERE created = 0 AND score = 0 AND label = 'one' AND flag IS NULL;
SELECT COUNT(*) = 1 AS ok FROM w;
