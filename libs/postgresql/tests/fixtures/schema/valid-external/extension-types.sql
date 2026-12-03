CREATE EXTENSION citext;
CREATE EXTENSION hstore;
CREATE TABLE accounts (
  id integer PRIMARY KEY,
  email citext NOT NULL UNIQUE,
  aliases public.citext[] DEFAULT '{}'::citext[],
  attributes hstore DEFAULT ''::public.hstore NOT NULL
);
CREATE FUNCTION domain_of(address citext) RETURNS citext LANGUAGE sql IMMUTABLE AS $$ SELECT split_part(address::text, '@', 2)::citext $$;
