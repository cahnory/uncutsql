-- WARNING: Operator class public.solo USING btree is dropped and created, so its dependents are rebuilt: exclusion constraint t_ex of public.t
BEGIN;
ALTER TABLE public.t DROP CONSTRAINT t_ex;
DROP OPERATOR CLASS public.solo USING btree;
CREATE OPERATOR CLASS public.solo FOR TYPE INTEGER USING btree AS OPERATOR 1 public.<<< (INTEGER, INTEGER), OPERATOR 2 public.<<= (INTEGER, INTEGER), OPERATOR 3 public.=== (INTEGER, INTEGER), OPERATOR 4 public.>>= (INTEGER, INTEGER), FUNCTION 1 (INTEGER, INTEGER) public.cmp(INTEGER, INTEGER);
ALTER TABLE public.t ADD CONSTRAINT t_ex EXCLUDE (b solo WITH ===);
COMMIT;
