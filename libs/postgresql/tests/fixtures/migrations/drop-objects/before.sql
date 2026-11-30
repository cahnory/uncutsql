CREATE SCHEMA audit;
CREATE TABLE audit.entry (
  id integer PRIMARY KEY,
  previous integer REFERENCES audit.entry,
  note text
);
CREATE TABLE audit.tag (entry integer REFERENCES audit.entry, tag text NOT NULL);
CREATE INDEX tag_entry ON audit.tag (entry);
CREATE TABLE keep (id integer PRIMARY KEY, entry integer);
CREATE TABLE archive (id integer REFERENCES keep);
CREATE VIEW audit.notes AS SELECT note FROM audit.entry;
CREATE VIEW audit.tagged AS SELECT n.note FROM audit.notes n;
CREATE VIEW kept AS SELECT id FROM keep;
CREATE VIEW mixed AS SELECT k.id FROM keep k JOIN audit.entry e ON e.id = k.entry;
