CREATE TABLE doc (
  id integer PRIMARY KEY,
  name text,
  payload jsonb,
  CONSTRAINT doc_name CHECK (name ~ '^a')
);
CREATE VIEW tagged AS SELECT id FROM doc WHERE payload @> '{"k": 1}';
