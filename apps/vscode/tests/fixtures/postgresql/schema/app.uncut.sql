CREATE SCHEMA app;

CREATE TABLE app.Accounts (
  ID integer PRIMARY KEY,
  "Name" text
);

CREATE INDEX accounts_name ON app.accounts ("Name");

CREATE VIEW app.account_names AS SELECT "Name" FROM app.accounts;

-- Same table name as in the public schema: a public reference must not reach it.
CREATE TABLE app.users (
  id integer PRIMARY KEY
);

CREATE TABLE app.posts (
  id integer PRIMARY KEY,
  author integer REFERENCES public.users (id)
);
