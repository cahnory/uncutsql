BEGIN;
UPDATE subscribers SET email = lower(btrim(email));
DELETE FROM subscribers AS s USING subscribers AS kept WHERE kept.email = s.email AND kept.id < s.id;
ALTER TABLE subscribers ADD CONSTRAINT subscribers_email_key UNIQUE (email);
COMMIT;
