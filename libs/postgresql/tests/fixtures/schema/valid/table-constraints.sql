-- Table constraints: named and unnamed CHECK, UNIQUE, PRIMARY KEY and FOREIGN KEY.
CREATE SCHEMA billing;
CREATE TABLE billing.accounts (
  id integer,
  region text,
  email text,
  CONSTRAINT accounts_pk PRIMARY KEY (id, region),
  UNIQUE (email),
  UNIQUE NULLS NOT DISTINCT (region, email) DEFERRABLE,
  CHECK (id > 0)
);
CREATE TABLE IF NOT EXISTS billing.invoices (
  id integer PRIMARY KEY,
  account_id integer NOT NULL,
  account_region text NOT NULL,
  total numeric(12, 2) CHECK (total >= 0),
  CONSTRAINT invoices_account_fk FOREIGN KEY (account_id, account_region)
    REFERENCES billing.accounts (id, region) MATCH FULL ON DELETE CASCADE ON UPDATE NO ACTION
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (account_id, account_region) REFERENCES billing.accounts
    ON UPDATE CASCADE ON DELETE RESTRICT NOT DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT positive_total CHECK (total > 0 OR total IS NULL),
  UNIQUE NULLS DISTINCT (account_id, id) INITIALLY DEFERRED
);
