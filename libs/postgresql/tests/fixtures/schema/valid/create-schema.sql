-- CREATE SCHEMA, with and without IF NOT EXISTS.
CREATE SCHEMA app;
CREATE SCHEMA IF NOT EXISTS app;
create schema "Quoted Schema";
-- AUTHORIZATION, and schema elements, which are created in the schema, by kind.
CREATE SCHEMA role_word AUTHORIZATION CURRENT_USER;
CREATE SCHEMA with_elements AUTHORIZATION CURRENT_USER
  CREATE VIEW v AS SELECT a FROM t
  CREATE TABLE t (a integer DEFAULT nextval('q'))
  CREATE SEQUENCE q
  CREATE INDEX i ON t (a);
