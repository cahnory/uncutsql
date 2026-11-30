-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Dropping column b of t removes its data.
-- WARNING: Dropping column g of t removes its data.
ALTER TABLE t DROP INDEX iab, DROP INDEX ib, DROP INDEX ub, DROP COLUMN b, DROP COLUMN g, MODIFY COLUMN h INT GENERATED ALWAYS AS (c + 1) STORED, ADD INDEX iab (a);
