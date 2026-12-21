BEGIN;
DROP INDEX public.t_a;
DROP OPERATOR CLASS public.solo USING btree;
DROP OPERATOR CLASS public.my_ops USING btree;
DROP OPERATOR FAMILY public.solo USING btree;
DROP OPERATOR FAMILY public.loose USING btree;
DROP OPERATOR FAMILY public.fam USING btree;
COMMIT;
