BEGIN;
TRUNCATE TABLE balances;
INSERT INTO balances (account_id, total) SELECT CAST(account_id AS bigint), CAST(sum(amount) AS bigint) FROM events GROUP BY account_id;
COMMIT;
