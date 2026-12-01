-- WARNING: Changing column main.e.grown from ENUM('a', 'b') to ENUM('a', 'b', 'c'): rows that do not convert fail the migration.
-- WARNING: Changing column main.e.shrunk from ENUM('a', 'b') to ENUM('a') fails the migration if a value of shrunk holds 'b'.
-- WARNING: Changing column main.u.v from UNION(n INTEGER) to UNION(n INTEGER, s VARCHAR): rows that do not convert fail the migration.
-- WARNING: Changing column main.r.v from UNION(n INTEGER, s VARCHAR) to UNION(n INTEGER) fails the migration if the table has rows, since v loses member s.
BEGIN;
ALTER TABLE main.e ALTER COLUMN grown SET DATA TYPE ENUM('a', 'b', 'c');
ALTER TABLE main.e ALTER COLUMN shrunk SET DATA TYPE ENUM('a');
ALTER TABLE main.u ALTER COLUMN v SET DATA TYPE UNION(n INTEGER, s VARCHAR);
ALTER TABLE main.r ALTER COLUMN v SET DATA TYPE UNION(n INTEGER);
COMMIT;
