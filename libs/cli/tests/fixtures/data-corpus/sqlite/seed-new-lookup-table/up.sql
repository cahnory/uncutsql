BEGIN;
CREATE TABLE currencies (code text NOT NULL PRIMARY KEY, label text NOT NULL, decimals integer NOT NULL);
INSERT INTO currencies (code, label, decimals) VALUES
  ('EUR', 'Euro', 2),
  ('USD', 'US dollar', 2),
  ('JPY', 'Yen', 0);
COMMIT;
