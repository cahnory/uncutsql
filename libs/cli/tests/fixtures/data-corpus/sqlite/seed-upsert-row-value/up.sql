BEGIN;
INSERT INTO plans (code, label, price_cents) VALUES
  ('free', 'Free', 0),
  ('pro', 'Pro', 1500),
  ('team', 'Team', 4900)
ON CONFLICT (code) DO UPDATE SET (label, price_cents) = (excluded.label, excluded.price_cents);
COMMIT;
