-- P16: fails with division by zero unless the rebuilt index answers with the new body (a stale
-- index returns a = 30 for k(a) = 60) and the stored generated values are recomputed.
SET enable_seqscan = off;
SELECT 1 / (SELECT count(*) FROM t WHERE k(a) = 60 AND a = 20)::integer;
RESET enable_seqscan;
SELECT 1 / (SELECT count(*) FROM t WHERE a = 10 AND g = 30)::integer;
-- The view reads the new body at run time, and the default calls it.
SELECT 1 / (SELECT count(*) FROM v WHERE a = 10 AND x = 30 AND l = 'n1')::integer;
INSERT INTO t DEFAULT VALUES;
SELECT 1 / ((SELECT count(*) FROM t WHERE a = 3 AND g = 9) = 2)::integer;
SELECT 1 / (added(1) = 2)::integer;
