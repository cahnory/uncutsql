-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Dropping column z of r removes its data.
ALTER TABLE r DROP CHECK r_chk_1, DROP CHECK xy, DROP COLUMN z, RENAME COLUMN x TO w, ADD CONSTRAINT xy CHECK (w < y);
