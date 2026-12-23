DECLARE EXTERNAL ROLE uncutsql_priv_r;
CREATE SCHEMA app;
CREATE TABLE u (id integer GENERATED ALWAYS AS IDENTITY, d integer);
GRANT SELECT ON u TO uncutsql_priv_r;
GRANT UPDATE (d) ON u TO uncutsql_priv_r;
GRANT USAGE ON SEQUENCE u_id_seq TO uncutsql_priv_r;
GRANT USAGE ON SCHEMA app TO uncutsql_priv_r;
CREATE SEQUENCE app.q;
GRANT USAGE ON SEQUENCE app.q TO uncutsql_priv_r;
