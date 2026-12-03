-- Temporary tables only support ON COMMIT DROP.
CREATE TEMPORARY TABLE t (a integer) ON COMMIT DELETE ROWS;
