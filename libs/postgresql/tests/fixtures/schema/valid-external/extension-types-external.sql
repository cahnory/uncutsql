DECLARE EXTERNAL EXTENSION citext SCHEMA extensions;
CREATE TABLE users (
  id integer PRIMARY KEY,
  login extensions.citext NOT NULL,
  aliases extensions.citext[]
);
CREATE FUNCTION login_of(value extensions.citext) RETURNS extensions.citext LANGUAGE sql IMMUTABLE AS $$ SELECT value $$;
