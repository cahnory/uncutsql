-- Fails with division by zero unless the seeded values survived and the expression changed.
SELECT 1 / (SELECT count(*) FROM item
  WHERE id IN (1, 2) AND serial IN (1, 2) AND counter IN (10, 11) AND total = price * 3)::integer / 2;
-- The new identity and default apply to new rows. SET START does not restart a sequence, so the
-- counter continues from its current value with the new increment.
INSERT INTO item (price) VALUES (9);
SELECT 1 / (SELECT count(*) FROM item WHERE id = 100 AND serial = 0 AND counter = 13)::integer;
