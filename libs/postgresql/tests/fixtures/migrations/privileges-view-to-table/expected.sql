BEGIN;
DROP VIEW public.v;
CREATE TABLE public.v (
  a INTEGER
);
GRANT SELECT ON TABLE public.v TO uncutsql_priv_r;
GRANT SELECT (a) ON TABLE public.v TO uncutsql_priv_s;
COMMIT;
