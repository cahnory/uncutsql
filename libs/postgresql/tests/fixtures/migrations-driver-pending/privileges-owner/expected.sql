BEGIN;
ALTER FUNCTION public.f() OWNER TO uncutsql_priv_s;
ALTER TABLE public.kept OWNER TO uncutsql_priv_s;
ALTER TABLE public.changed OWNER TO uncutsql_priv_s;
GRANT INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLE public.changed TO uncutsql_priv_s;
COMMIT;
