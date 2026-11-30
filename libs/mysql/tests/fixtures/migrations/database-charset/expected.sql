-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
ALTER DATABASE app CHARACTER SET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
ALTER TABLE app.t MODIFY COLUMN a VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci, DEFAULT CHARACTER SET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci;
