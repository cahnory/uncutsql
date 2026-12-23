DECLARE EXTERNAL ROLE uncutsql_priv_r;
DECLARE EXTERNAL ROLE uncutsql_priv_s;
DECLARE EXTERNAL ROLE uncutsql_priv_o;
CREATE TABLE v (a integer);
GRANT SELECT ON v TO uncutsql_priv_r;
GRANT SELECT (a) ON v TO uncutsql_priv_s;
