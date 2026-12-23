-- WARNING: Adding an identity to public.existing.a does not move its sequence past existing values; inserts may fail on a unique key until the sequence is restarted.
BEGIN;
ALTER TABLE public.added ADD COLUMN b INTEGER GENERATED ALWAYS AS IDENTITY CONSTRAINT added_b_not_null NOT NULL;
ALTER TABLE public.existing ALTER COLUMN a ADD GENERATED ALWAYS AS IDENTITY;
ALTER TABLE public.moved ADD COLUMN b INTEGER GENERATED ALWAYS AS IDENTITY CONSTRAINT moved_b_not_null NOT NULL;
ALTER TABLE public.moved OWNER TO CURRENT_USER;
REVOKE SELECT ON SEQUENCE public.added_b_seq FROM uncutsql_def_r;
GRANT USAGE ON SEQUENCE public.added_b_seq TO uncutsql_def_r;
REVOKE SELECT ON SEQUENCE public.existing_a_seq FROM uncutsql_def_r;
GRANT USAGE ON SEQUENCE public.existing_a_seq TO uncutsql_def_r;
REVOKE SELECT ON SEQUENCE public.moved_b_seq FROM uncutsql_def_r;
GRANT USAGE ON SEQUENCE public.moved_b_seq TO uncutsql_def_r;
COMMIT;
