-- WARNING: Operator class public.my_ops USING my_index is dropped and created, so its dependents are rebuilt: exclusion constraint t_ex of public.t, index public.t_a
BEGIN;
DROP INDEX public.t_a;
ALTER TABLE public.t DROP CONSTRAINT t_ex;
DROP OPERATOR CLASS public.my_ops USING my_index;
DROP OPERATOR FAMILY public.my_ops USING my_index;
CREATE FUNCTION public.am_handler2(INTERNAL) RETURNS INDEX_AM_HANDLER LANGUAGE internal AS $$bthandler$$;
DROP ACCESS METHOD my_index;
CREATE ACCESS METHOD my_index TYPE INDEX HANDLER public.am_handler2;
CREATE OPERATOR FAMILY public.my_ops USING my_index;
CREATE OPERATOR CLASS public.my_ops FOR TYPE INTEGER USING my_index AS OPERATOR 1 public.<<< (INTEGER, INTEGER), OPERATOR 2 public.<<= (INTEGER, INTEGER), OPERATOR 3 public.=== (INTEGER, INTEGER), OPERATOR 4 public.>>= (INTEGER, INTEGER), OPERATOR 5 public.>>> (INTEGER, INTEGER), FUNCTION 1 (INTEGER, INTEGER) public.cmp(INTEGER, INTEGER);
ALTER TABLE public.t ADD CONSTRAINT t_ex EXCLUDE USING my_index (b my_ops WITH ===);
CREATE INDEX t_a ON public.t USING my_index (a my_ops);
COMMIT;
