-- The rebuilt index answers with the new body: a stale one returns a = 30 for k(a) = 60.
SET enable_seqscan = off;
SELECT 1 / (SELECT count(*) FROM t WHERE k(a) = 60 AND a = 20)::integer;
RESET enable_seqscan;
-- The CHECK is validated and applies the new body (34 * 3 = 102).
SELECT 1 / (SELECT count(*) FROM pg_constraint WHERE conname = 't_k_check' AND convalidated)::integer;
DO $$
BEGIN
  INSERT INTO t (a) VALUES (34);
  RAISE EXCEPTION 't_k_check accepted a row that breaks it under the new body';
EXCEPTION WHEN check_violation THEN NULL;
END
$$;
