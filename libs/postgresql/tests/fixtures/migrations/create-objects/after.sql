CREATE TABLE existing (id integer PRIMARY KEY, label text);
CREATE SCHEMA app;
CREATE TABLE app.person (id integer PRIMARY KEY, name text NOT NULL DEFAULT 'anonymous');
CREATE TABLE app.account (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner integer NOT NULL REFERENCES app.person ON DELETE CASCADE,
  existing integer REFERENCES existing,
  email text COLLATE "C" UNIQUE CHECK (email <> ''),
  parent bigint,
  FOREIGN KEY (parent) REFERENCES app.account (id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (owner > 0 AND parent <> id)
);
CREATE INDEX account_owner ON app.account (owner);
CREATE UNIQUE INDEX person_name ON app.person (lower(name)) WHERE name <> 'anonymous';
CREATE VIEW app.named AS SELECT a.id, p.name FROM app.account a JOIN app.person p ON p.id = a.owner;
CREATE VIEW app.recent AS SELECT id FROM app.named ORDER BY id DESC LIMIT 10;
CREATE VIEW labels AS SELECT label FROM existing;
