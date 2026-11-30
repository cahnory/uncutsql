CREATE TABLE account (
  id bigint PRIMARY KEY,
  email varchar(100),
  score bigint NOT NULL DEFAULT 1,
  handle text UNIQUE,
  note varchar(200),
  created integer NOT NULL DEFAULT 0,
  owner integer REFERENCES account
);
CREATE TABLE login (account integer REFERENCES account, at integer);
CREATE VIEW account_emails AS SELECT email FROM account;
