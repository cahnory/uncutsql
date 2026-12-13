CREATE TABLE note (id integer);
CREATE TABLE ticket (
  id integer GENERATED ALWAYS AS IDENTITY (UNLOGGED),
  label text
);
