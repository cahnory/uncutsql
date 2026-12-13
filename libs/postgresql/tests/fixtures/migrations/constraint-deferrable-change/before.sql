CREATE TABLE parent (id integer PRIMARY KEY);
CREATE TABLE child (
  id integer,
  a integer CONSTRAINT child_a_fkey REFERENCES parent (id),
  b integer CONSTRAINT child_b_fkey REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED,
  c integer CONSTRAINT child_c_fkey REFERENCES parent (id) DEFERRABLE
);
