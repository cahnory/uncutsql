-- ADR 0073 Decision 17.2: the wrapper, the server and the publication belong to another tool.
DECLARE EXTERNAL FOREIGN DATA WRAPPER ext_wrapper;
DECLARE EXTERNAL SERVER ext_server;
DECLARE EXTERNAL PUBLICATION ext_publication;

CREATE FOREIGN TABLE remote_items (id integer NOT NULL, name text)
  SERVER ext_server OPTIONS (schema_name 'remote', table_name 'items');

CREATE USER MAPPING FOR CURRENT_USER SERVER ext_server OPTIONS (user 'reader');

CREATE SERVER managed_server FOREIGN DATA WRAPPER ext_wrapper;
