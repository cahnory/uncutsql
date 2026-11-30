-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Changing the type of column a of t converts its values; the statement fails if a value does not fit.
-- WARNING: Changing the type of column b of t converts its values; the statement fails if a value does not fit.
ALTER TABLE t MODIFY COLUMN a VARCHAR(10) CHARACTER SET latin1 COLLATE latin1_swedish_ci, MODIFY COLUMN b TEXT CHARACTER SET latin1 COLLATE latin1_swedish_ci NOT NULL, DEFAULT CHARACTER SET = latin1 COLLATE = latin1_swedish_ci;
