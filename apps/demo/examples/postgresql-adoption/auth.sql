-- Stands in for the auth.users table of Supabase Auth, reduced to the columns the demo uses.
-- Hoppscotch does not use Supabase; UncutSQL never creates or alters this schema.
CREATE SCHEMA auth;

CREATE TABLE auth.users (id uuid PRIMARY KEY, email text);
