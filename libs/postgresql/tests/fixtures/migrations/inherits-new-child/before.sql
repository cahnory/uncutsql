CREATE TABLE parent (
  id integer PRIMARY KEY,
  name text NOT NULL,
  CONSTRAINT parent_id_positive CHECK (id > 0)
);
