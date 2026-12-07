CREATE TABLE accounts (id integer NOT NULL PRIMARY KEY, deleted_at text);
CREATE TABLE sessions (id integer NOT NULL PRIMARY KEY, account_id integer NOT NULL, token text, expires_at text NOT NULL);
CREATE TABLE api_keys (id integer NOT NULL PRIMARY KEY, account_id integer NOT NULL, revoked integer);
