CREATE TABLE t (
  id integer,
  a integer CONSTRAINT t_a_not_null NOT NULL NO INHERIT,
  b integer CONSTRAINT t_b_not_null NOT NULL
);
