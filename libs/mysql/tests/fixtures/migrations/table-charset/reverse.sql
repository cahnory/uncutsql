-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_1 CHECK (NOT REGEXP_LIKE(CAST(a AS CHAR), '[^[:ascii:] -ÿ€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]', 'c'));
ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_2 CHECK (NOT REGEXP_LIKE(CAST(b AS CHAR), '[^[:ascii:] -ÿ€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]', 'c'));
ALTER TABLE t DROP CHECK __uncutsql_guard_1, DROP CHECK __uncutsql_guard_2, MODIFY COLUMN a VARCHAR(10) CHARACTER SET latin1 COLLATE latin1_swedish_ci, MODIFY COLUMN b LONGTEXT CHARACTER SET latin1 COLLATE latin1_swedish_ci NOT NULL, DEFAULT CHARACTER SET = latin1 COLLATE = latin1_swedish_ci;
