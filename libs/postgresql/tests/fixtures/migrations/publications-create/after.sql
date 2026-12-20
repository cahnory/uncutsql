CREATE SCHEMA app;
CREATE TABLE app.u (id integer PRIMARY KEY);
CREATE TABLE app.v (id integer PRIMARY KEY);
CREATE TABLE t (id integer PRIMARY KEY, name text, active boolean);
CREATE PUBLICATION p_all FOR ALL TABLES WITH (publish = 'insert, update');
CREATE PUBLICATION p_tables FOR TABLE t (id, name) WHERE (active);
CREATE PUBLICATION p_schema FOR TABLES IN SCHEMA app WITH (publish_via_partition_root = true);
CREATE PUBLICATION p_empty;
COMMENT ON PUBLICATION p_empty IS 'nothing yet';
