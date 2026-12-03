-- The form of feedbin's pg_dump: qualified calls to an extension function in public.
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;
CREATE EXTENSION pgcrypto;
CREATE TABLE public.entries (
  id integer PRIMARY KEY,
  guid uuid DEFAULT public.uuid_generate_v4() NOT NULL,
  public_id uuid DEFAULT uuid_generate_v4() NOT NULL,
  token uuid DEFAULT gen_random_uuid() NOT NULL,
  salt text DEFAULT gen_salt('bf'),
  digest bytea CHECK (digest <> public.digest(''::text, 'sha256'))
);
CREATE INDEX entries_salt_digest ON public.entries (digest(salt, 'sha256'));
