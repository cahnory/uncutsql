CREATE TABLE accounts (id integer NOT NULL PRIMARY KEY, status text NOT NULL);
CREATE TABLE tokens (id integer NOT NULL PRIMARY KEY, account_id integer NOT NULL, kind text NOT NULL);
