CREATE SCHEMA "__uncutsql_app";
CREATE TABLE "__uncutsql_audit" (a integer CONSTRAINT "__uncutsql_positive" CHECK (a > 0));
CREATE TABLE t (a integer);
CREATE INDEX "__uncutsql_index" ON t (a);
CREATE VIEW "__uncutsql_view" AS SELECT a FROM t;
