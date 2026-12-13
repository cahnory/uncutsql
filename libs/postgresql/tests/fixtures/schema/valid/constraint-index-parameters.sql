CREATE TABLE t (
  id integer PRIMARY KEY WITH (fillfactor = 70) USING INDEX TABLESPACE pg_default,
  a integer UNIQUE NULLS NOT DISTINCT WITH (deduplicate_items = off),
  b integer,
  c integer,
  CONSTRAINT t_b_key UNIQUE (b) INCLUDE (c) WITH (fillfactor = 80),
  CONSTRAINT t_c_d_pkey_alt UNIQUE NULLS NOT DISTINCT (c, a) INCLUDE (b) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE u (a integer, b integer, c integer, PRIMARY KEY (a, b) INCLUDE (c) WITH (fillfactor = 90));
ALTER TABLE u ADD CONSTRAINT u_c_key UNIQUE (c) INCLUDE (a) USING INDEX TABLESPACE pg_default;
