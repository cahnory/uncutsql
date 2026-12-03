CREATE TABLE accounts (
  id integer PRIMARY KEY,
  legacy text
);
CREATE TABLE logins (
  account integer REFERENCES accounts (id)
);
ALTER TABLE accounts ADD COLUMN email text;
ALTER TABLE accounts DROP COLUMN legacy;
CREATE INDEX accounts_email ON accounts (email);
ALTER TABLE accounts RENAME TO clients;
CREATE TABLE sessions (
  client integer REFERENCES clients (id)
);
