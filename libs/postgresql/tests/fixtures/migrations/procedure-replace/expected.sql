-- WARNING: Function public.r(integer) is dropped and created: its owner and privileges are written again as the schema files declare them
BEGIN;
DROP PROCEDURE public.r(INTEGER) RESTRICT;
CREATE OR REPLACE PROCEDURE public.p(v INTEGER, w INTEGER DEFAULT 2) LANGUAGE sql SECURITY DEFINER AS $$ SELECT v + w $$;
CREATE PROCEDURE public.r(w INTEGER) LANGUAGE sql AS $$ SELECT w $$;
COMMIT;
