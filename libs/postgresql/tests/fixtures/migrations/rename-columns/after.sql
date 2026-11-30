CREATE TABLE person (
  id integer PRIMARY KEY,
  given text NOT NULL CHECK (given <> ''),
  family text COLLATE "POSIX",
  age integer NOT NULL DEFAULT 0,
  UNIQUE (given, family)
);
CREATE INDEX person_last ON person (family);
CREATE VIEW adults AS SELECT given FROM person WHERE age >= 18;
