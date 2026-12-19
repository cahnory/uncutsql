-- CREATE EXTENSION … CASCADE installs the required extensions too; citext requires none.
CREATE EXTENSION citext VERSION '1.8' CASCADE;
CREATE TABLE users (id integer PRIMARY KEY, email citext NOT NULL);
