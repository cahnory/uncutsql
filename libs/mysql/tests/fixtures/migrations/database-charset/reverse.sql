-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE app.t ADD CONSTRAINT __uncutsql_guard_1 CHECK (NOT REGEXP_LIKE(CAST(a AS CHAR), '[^[:ascii:] -ÿ€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]', 'c'));
ALTER DATABASE app CHARACTER SET = latin1 COLLATE = latin1_swedish_ci;
ALTER TABLE app.t DROP CHECK __uncutsql_guard_1, MODIFY COLUMN a VARCHAR(10) CHARACTER SET latin1 COLLATE latin1_swedish_ci, DEFAULT CHARACTER SET = latin1 COLLATE = latin1_swedish_ci;
