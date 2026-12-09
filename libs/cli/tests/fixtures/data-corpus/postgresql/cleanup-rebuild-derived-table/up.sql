BEGIN;
TRUNCATE TABLE balances;
INSERT INTO balances (account_id, total) SELECT account_id, sum(amount) FROM events GROUP BY account_id;
COMMIT;
