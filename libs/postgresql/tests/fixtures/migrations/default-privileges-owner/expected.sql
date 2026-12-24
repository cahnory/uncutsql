BEGIN;
ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO uncutsql_def_r;
ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO uncutsql_def_r;
ALTER DEFAULT PRIVILEGES FOR ROLE uncutsql_def_o GRANT DELETE ON TABLES TO uncutsql_def_r;
CREATE SCHEMA app;
ALTER SCHEMA app OWNER TO uncutsql_def_o;
CREATE SEQUENCE public.plain_a_seq AS INTEGER;
CREATE SEQUENCE public.given_a_seq AS INTEGER;
CREATE TABLE public.plain (
  a INTEGER CONSTRAINT plain_a_not_null NOT NULL DEFAULT nextval('plain_a_seq'::regclass)
);
CREATE TABLE public.given (
  a INTEGER CONSTRAINT given_a_not_null NOT NULL DEFAULT nextval('given_a_seq'::regclass)
);
ALTER SEQUENCE public.plain_a_seq OWNED BY public.plain.a;
ALTER SEQUENCE public.given_a_seq OWNED BY public.given.a;
ALTER TABLE public.plain OWNER TO uncutsql_def_o;
ALTER TABLE public.given OWNER TO uncutsql_def_o;
REVOKE USAGE ON SEQUENCE public.plain_a_seq FROM uncutsql_def_r;
REVOKE SELECT ON TABLE public.plain FROM uncutsql_def_r;
COMMIT;
