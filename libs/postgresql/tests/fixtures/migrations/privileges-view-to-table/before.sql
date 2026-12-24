DECLARE EXTERNAL ROLE uncutsql_priv_r;
DECLARE EXTERNAL ROLE uncutsql_priv_s;
DECLARE EXTERNAL ROLE uncutsql_priv_o;
CREATE VIEW v AS SELECT 1 AS a;
GRANT SELECT ON v TO uncutsql_priv_r;
GRANT SELECT (a) ON v TO uncutsql_priv_s;
