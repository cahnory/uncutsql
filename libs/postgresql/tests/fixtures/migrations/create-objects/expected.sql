BEGIN;
CREATE SCHEMA app;
CREATE TABLE app.person (
  id INTEGER CONSTRAINT person_pkey PRIMARY KEY CONSTRAINT person_id_not_null NOT NULL,
  name TEXT CONSTRAINT person_name_not_null NOT NULL DEFAULT 'anonymous'
);
CREATE TABLE app.account (
  id BIGINT GENERATED ALWAYS AS IDENTITY CONSTRAINT account_pkey PRIMARY KEY CONSTRAINT account_id_not_null NOT NULL,
  owner INTEGER CONSTRAINT account_owner_not_null NOT NULL,
  existing INTEGER,
  email TEXT COLLATE "C" CONSTRAINT account_email_key UNIQUE CONSTRAINT account_email_check CHECK (email <> ''),
  parent BIGINT,
  CONSTRAINT account_check CHECK (owner > 0 AND parent <> id)
);
ALTER TABLE app.account ADD CONSTRAINT account_existing_fkey FOREIGN KEY (existing) REFERENCES public.existing (id);
ALTER TABLE app.account ADD CONSTRAINT account_owner_fkey FOREIGN KEY (owner) REFERENCES app.person (id) ON DELETE CASCADE;
ALTER TABLE app.account ADD CONSTRAINT account_parent_fkey FOREIGN KEY (parent) REFERENCES app.account (id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX person_name ON app.person (lower(name)) WHERE name <> 'anonymous';
CREATE INDEX account_owner ON app.account (owner);
CREATE VIEW app.named AS SELECT a.id, p.name FROM app.account AS a JOIN app.person AS p ON p.id = a.owner;
CREATE VIEW app.recent AS SELECT id FROM app.named ORDER BY id DESC LIMIT 10;
CREATE VIEW public.labels AS SELECT label FROM public.existing;
COMMIT;
