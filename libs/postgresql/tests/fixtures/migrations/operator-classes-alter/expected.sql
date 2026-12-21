-- WARNING: Operator class public.my_ops USING btree is dropped and created, so its dependents are rebuilt: index public.t_a
BEGIN;
DROP INDEX public.t_a;
DROP OPERATOR CLASS public.my_ops USING btree;
ALTER OPERATOR FAMILY public.loose USING btree DROP OPERATOR 3 (INTEGER, INTEGER);
CREATE OPERATOR CLASS public.my_ops FOR TYPE INTEGER USING btree FAMILY public.fam AS OPERATOR 1 public.<<< (INTEGER, INTEGER), OPERATOR 2 public.<<= (INTEGER, INTEGER), OPERATOR 3 public.=== (INTEGER, INTEGER), OPERATOR 4 public.>>= (INTEGER, INTEGER), FUNCTION 1 (INTEGER, INTEGER) public.cmp(INTEGER, INTEGER);
ALTER OPERATOR FAMILY public.loose USING btree ADD OPERATOR 1 public.<<< (INTEGER, INTEGER);
ALTER OPERATOR FAMILY public.loose USING btree OWNER TO pg_read_all_data;
ALTER OPERATOR CLASS public.solo USING btree OWNER TO CURRENT_USER;
CREATE INDEX t_a ON public.t (a my_ops);
COMMIT;
