CREATE TABLE existing (id integer PRIMARY KEY);
CREATE FUNCTION is_positive(a integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT a > 0';
CREATE FUNCTION one() RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1';
CREATE DOMAIN kept AS integer CONSTRAINT kept_positive CHECK (is_positive(VALUE));
CREATE DOMAIN positive AS integer DEFAULT one() CONSTRAINT positive_only CHECK (is_positive(VALUE)) CHECK (VALUE < 100);
CREATE TABLE item (id integer PRIMARY KEY, qty positive);
