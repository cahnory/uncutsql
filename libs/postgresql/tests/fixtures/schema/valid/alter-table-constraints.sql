-- Out-of-line constraints in pg_dump style: ALTER TABLE ... ADD [CONSTRAINT name] table_constraint.
CREATE SCHEMA app;
CREATE TABLE app.accounts (
  id integer NOT NULL,
  region text NOT NULL,
  email text,
  owner_id integer,
  balance numeric(12, 2)
);
CREATE TABLE public.owners (
  id integer NOT NULL,
  account_id integer,
  account_region text
);
ALTER TABLE ONLY app.accounts ADD CONSTRAINT accounts_pkey PRIMARY KEY (id, region);
ALTER TABLE ONLY public.owners ADD CONSTRAINT owners_pkey PRIMARY KEY (id);
ALTER TABLE app.accounts ADD CONSTRAINT accounts_email_key UNIQUE (email);
ALTER TABLE ONLY app.accounts ADD UNIQUE NULLS NOT DISTINCT (owner_id, email) DEFERRABLE;
ALTER TABLE ONLY app.accounts ADD CONSTRAINT accounts_balance_check CHECK (balance >= 0);
ALTER TABLE app.accounts ADD CHECK (id > 0);
ALTER TABLE ONLY public.owners
  ADD CONSTRAINT owners_account_fkey FOREIGN KEY (account_id, account_region)
  REFERENCES app.accounts (id, region) MATCH FULL ON DELETE SET NULL ON UPDATE CASCADE
  DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE public.owners ADD FOREIGN KEY (account_id, account_region) REFERENCES app.accounts;
