CREATE SCHEMA "__uncutsql_app";
CREATE TABLE "__UNCUTSQL_audit" (a INTEGER);
CREATE TABLE t ("__uncutsql_note" VARCHAR);
CREATE INDEX "__uncutsql_index" ON t ("__uncutsql_note");
CREATE VIEW "__uncutsql_view" AS SELECT a FROM "__UNCUTSQL_audit";
