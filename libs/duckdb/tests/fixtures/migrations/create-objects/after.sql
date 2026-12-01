CREATE TABLE keep (a INTEGER);
CREATE SCHEMA app;
CREATE TABLE app.Account (id BIGINT PRIMARY KEY, email VARCHAR NOT NULL UNIQUE, tags VARCHAR[] DEFAULT []);
CREATE TABLE app."Order" (
  id BIGINT PRIMARY KEY,
  account BIGINT REFERENCES Account,
  parent BIGINT REFERENCES "Order",
  total DECIMAL(12, 2) CHECK (total >= 0),
  doubled DECIMAL(12, 2) GENERATED ALWAYS AS (total * 2),
  shipping STRUCT(city VARCHAR, zip VARCHAR)
);
CREATE INDEX order_account ON app."Order" (account);
CREATE UNIQUE INDEX "Email Lower" ON app.Account ((lower(email)));
CREATE VIEW app.totals AS SELECT account, sum(total) AS total FROM app."Order" GROUP BY account;
CREATE VIEW big_totals AS SELECT account FROM app.totals WHERE total > 100;
CREATE VIEW kept AS SELECT a FROM keep;
