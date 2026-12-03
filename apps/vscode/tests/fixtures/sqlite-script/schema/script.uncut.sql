CREATE TABLE accounts (
  id INTEGER PRIMARY KEY
);
CREATE TABLE logins (
  account INTEGER REFERENCES accounts (id)
);
CREATE TABLE drafts (
  legacy TEXT
);
DROP TABLE drafts;
CREATE TABLE drafts (
  body TEXT
);
ALTER TABLE accounts ADD COLUMN email TEXT;
CREATE INDEX accounts_email ON accounts (email);
ALTER TABLE accounts RENAME TO clients;
CREATE TABLE sessions (
  client INTEGER REFERENCES clients (id)
);
