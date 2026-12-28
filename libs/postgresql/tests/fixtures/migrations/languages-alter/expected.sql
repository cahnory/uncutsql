BEGIN;
CREATE FUNCTION public.pl_handler2() RETURNS LANGUAGE_HANDLER LANGUAGE c AS $$$libdir/plpgsql$$, $$plpgsql_call_handler$$;
CREATE OR REPLACE LANGUAGE pl_a HANDLER public.pl_handler2 INLINE public.pl_inline;
CREATE OR REPLACE TRUSTED LANGUAGE pl_b HANDLER public.pl_handler;
ALTER LANGUAGE pl_c OWNER TO pg_read_all_data;
CREATE OR REPLACE LANGUAGE pl_d HANDLER public.pl_handler;
ALTER LANGUAGE pl_d OWNER TO CURRENT_USER;
COMMIT;
