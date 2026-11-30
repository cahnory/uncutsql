-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Changing the type of column a of app.t converts its values; the statement fails if a value does not fit.
ALTER DATABASE app CHARACTER SET = latin1 COLLATE = latin1_swedish_ci;
ALTER TABLE app.t MODIFY COLUMN a VARCHAR(10) CHARACTER SET latin1 COLLATE latin1_swedish_ci, DEFAULT CHARACTER SET = latin1 COLLATE = latin1_swedish_ci;
