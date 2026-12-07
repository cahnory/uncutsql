CREATE TABLE events (id bigint PRIMARY KEY, account_id bigint NOT NULL, amount integer NOT NULL);
CREATE TABLE balances (account_id bigint PRIMARY KEY, total bigint NOT NULL);
