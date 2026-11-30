-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Dropping column w of r removes its data.
ALTER TABLE r DROP CHECK xy, DROP COLUMN w, ADD COLUMN x INT FIRST, ADD COLUMN z INT AFTER y, ADD CONSTRAINT r_chk_1 CHECK (z > 0), ADD CONSTRAINT xy CHECK (x < y);
