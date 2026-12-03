CREATE TYPE account_plan AS ENUM ('free', 'pro');

CREATE TABLE accounts (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  public_id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  email varchar(320) NOT NULL UNIQUE,
  display_name text GENERATED ALWAYS AS (lower(email)) STORED,
  active boolean NOT NULL DEFAULT true,
  plan account_plan NOT NULL DEFAULT 'free',
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE accounts IS 'Customer accounts.';

COMMENT ON COLUMN accounts.plan IS 'Billing plan: ''free'' until upgraded.';
