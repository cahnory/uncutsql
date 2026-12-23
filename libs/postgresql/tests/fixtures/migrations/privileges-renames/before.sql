DECLARE EXTERNAL ROLE uncutsql_priv_r;
CREATE SCHEMA app;
CREATE TABLE t (id integer GENERATED ALWAYS AS IDENTITY, c integer);
GRANT SELECT ON t TO uncutsql_priv_r;
GRANT UPDATE (c) ON t TO uncutsql_priv_r;
GRANT USAGE ON SEQUENCE t_id_seq TO uncutsql_priv_r;
GRANT USAGE ON SCHEMA app TO uncutsql_priv_r;
CREATE SEQUENCE app.q;
GRANT USAGE ON SEQUENCE app.q TO uncutsql_priv_r;
