-- ON COMMIT needs a temporary table, itself out of scope: tests/create-table.test.ts checks it alone.
CREATE TEMPORARY TABLE t (a integer) ON COMMIT DELETE ROWS;
