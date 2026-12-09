BEGIN;
UPDATE subscribers SET email = lower(trim(email));
DELETE FROM subscribers WHERE id NOT IN (SELECT min(id) FROM subscribers GROUP BY email);
CREATE UNIQUE INDEX subscribers_email ON subscribers (email);
COMMIT;
