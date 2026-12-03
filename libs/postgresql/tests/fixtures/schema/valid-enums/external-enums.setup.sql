CREATE SCHEMA auth;
CREATE TYPE auth.level AS ENUM ('aal1', 'aal2');
CREATE TYPE auth."Factor Type" AS ENUM ();
CREATE TABLE auth.sessions (id integer PRIMARY KEY, level auth.level);
CREATE FUNCTION auth.current_level() RETURNS auth.level LANGUAGE sql STABLE AS 'SELECT ''aal1''::auth.level';
