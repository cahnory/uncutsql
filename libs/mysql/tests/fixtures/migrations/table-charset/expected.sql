-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER TABLE t MODIFY COLUMN a VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, MODIFY COLUMN b LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, DEFAULT CHARACTER SET = utf8mb4 COLLATE = utf8mb4_bin;
