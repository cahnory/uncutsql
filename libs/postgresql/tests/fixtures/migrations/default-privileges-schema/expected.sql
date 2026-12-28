BEGIN;
ALTER DEFAULT PRIVILEGES GRANT UPDATE ON TABLES TO uncutsql_def_r;
CREATE SCHEMA app;
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT USAGE ON SEQUENCES TO uncutsql_def_r;
ALTER DEFAULT PRIVILEGES IN SCHEMA app GRANT SELECT ON TABLES TO uncutsql_def_r;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT INSERT ON TABLES TO uncutsql_def_r;
CREATE SEQUENCE app.plain_a_seq AS INTEGER;
CREATE SEQUENCE app.given_a_seq AS INTEGER;
CREATE TABLE public.before_entry (
  a INTEGER
);
CREATE TABLE app.plain (
  a INTEGER CONSTRAINT plain_a_not_null NOT NULL DEFAULT nextval('app.plain_a_seq'::regclass)
);
CREATE TABLE public.after_entry (
  a INTEGER
);
CREATE TABLE app.given (
  a INTEGER CONSTRAINT given_a_not_null NOT NULL DEFAULT nextval('app.given_a_seq'::regclass)
);
ALTER SEQUENCE app.plain_a_seq OWNED BY app.plain.a;
ALTER SEQUENCE app.given_a_seq OWNED BY app.given.a;
REVOKE USAGE ON SEQUENCE app.plain_a_seq FROM uncutsql_def_r;
REVOKE SELECT, UPDATE ON TABLE app.plain FROM uncutsql_def_r;
REVOKE INSERT, UPDATE ON TABLE public.before_entry FROM uncutsql_def_r;
COMMIT;
