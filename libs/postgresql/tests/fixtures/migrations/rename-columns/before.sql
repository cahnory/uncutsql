CREATE TABLE person (
  id integer PRIMARY KEY,
  first text NOT NULL CHECK (first <> ''),
  last text COLLATE "C",
  age integer,
  UNIQUE (first, last)
);
CREATE INDEX person_last ON person (last);
CREATE VIEW adults AS SELECT first FROM person WHERE age >= 18;
