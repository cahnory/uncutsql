CREATE TABLE account (
  id integer PRIMARY KEY,
  email varchar(50) COLLATE "C",
  score integer DEFAULT 0,
  nickname text UNIQUE,
  legacy text CHECK (legacy <> ''),
  note text NOT NULL
);
CREATE INDEX account_legacy ON account (legacy);
CREATE TABLE login (account integer REFERENCES account, at integer);
CREATE VIEW account_emails AS SELECT email FROM account;
