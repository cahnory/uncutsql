-- Objects another tool owns (ADR 0024), referenced by managed objects. The setup script of the
-- same name creates them; the DECLARE statements are not PostgreSQL and are stripped.
DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY, email text UNIQUE);
DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;

CREATE SCHEMA app;

CREATE TABLE profiles (
  id uuid PRIMARY KEY REFERENCES auth.users,
  invited_by uuid DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE SET NULL,
  email text REFERENCES auth.users (email)
);

CREATE TABLE app.notes (
  id integer PRIMARY KEY,
  author uuid NOT NULL DEFAULT auth.uid(),
  CHECK (author <> auth.uid() OR id > 0),
  FOREIGN KEY (author) REFERENCES auth.users ON DELETE CASCADE
);

CREATE VIEW members AS SELECT id, email FROM auth.users;
