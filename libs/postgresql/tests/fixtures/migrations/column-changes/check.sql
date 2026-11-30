-- Fails with division by zero unless the seeded values survived the retypes and the rename.
SELECT 1 / (SELECT count(*) FROM account
  WHERE id = 1 AND email = 'a@example.com' AND score = 5 AND handle = 'ada' AND note = 'first'
    AND created = 0 AND owner IS NULL)::integer;
SELECT 1 / (SELECT count(*) FROM login JOIN account ON account.id = login.account)::integer / 2;
SELECT 1 / (SELECT count(*) FROM account_emails)::integer / 2;
