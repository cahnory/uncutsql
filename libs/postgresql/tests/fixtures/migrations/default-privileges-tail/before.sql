DECLARE EXTERNAL ROLE uncutsql_def_r;
DECLARE EXTERNAL ROLE uncutsql_def_o;
CREATE TABLE plain (a integer, b integer, c integer GENERATED ALWAYS AS IDENTITY);
CREATE TABLE granted (a integer, b integer, c integer GENERATED ALWAYS AS IDENTITY);
GRANT SELECT ON SEQUENCE granted_c_seq TO uncutsql_def_r;
CREATE TABLE owned (a integer, b integer, c integer GENERATED ALWAYS AS IDENTITY);
ALTER TABLE owned OWNER TO uncutsql_def_o;
ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO uncutsql_def_r;
ALTER DEFAULT PRIVILEGES FOR ROLE uncutsql_def_o GRANT SELECT ON SEQUENCES TO uncutsql_def_r;
