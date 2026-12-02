-- P9: fails with division by zero unless the view column became bigint, the stored values were
-- recomputed with the new body after the NULL::type release, and the index answers with it.
SELECT 1 / (SELECT count(*) FROM pg_attribute
  WHERE attrelid = 'v'::regclass AND attname = 'x' AND atttypid = 'bigint'::regtype)::integer;
SELECT 1 / (SELECT count(*) FROM t WHERE a = 10 AND g = 30)::integer;
SET enable_seqscan = off;
SELECT 1 / (SELECT count(*) FROM t WHERE k(a) = 60 AND a = 20)::integer;
RESET enable_seqscan;
SELECT 1 / (twice() = 6)::integer;
