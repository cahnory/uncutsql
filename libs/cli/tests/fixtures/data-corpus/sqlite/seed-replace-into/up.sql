BEGIN;
REPLACE INTO plans (code, label, price_cents) VALUES
  ('free', 'Free', 0),
  ('pro', 'Pro', 1500),
  ('team', 'Team', 4900);
COMMIT;
