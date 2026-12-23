DECLARE EXTERNAL ROLE uncutsql_priv_r;
DECLARE EXTERNAL ROLE uncutsql_priv_s;
DECLARE EXTERNAL ROLE uncutsql_priv_o;
CREATE TABLE t (a integer, b integer, c integer);
GRANT SELECT (a) ON t TO uncutsql_priv_r;
GRANT SELECT (c), UPDATE (c) ON t TO uncutsql_priv_s;
GRANT INSERT ON t TO uncutsql_priv_r;
GRANT SELECT (b) ON t TO uncutsql_priv_r;
