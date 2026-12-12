CREATE TABLE keep (id integer PRIMARY KEY);
CREATE UNLOGGED TABLE scratch (id integer NOT NULL, note text) WITH (fillfactor = 70, autovacuum_enabled = false);
