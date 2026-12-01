BEGIN;
CREATE SCHEMA app;
CREATE TABLE app.Account (
  id BIGINT,
  email VARCHAR NOT NULL,
  tags VARCHAR[] DEFAULT [],
  PRIMARY KEY (id),
  UNIQUE (email)
);
CREATE TABLE app."Order" (
  id BIGINT,
  account BIGINT,
  parent BIGINT,
  total DECIMAL(12,2),
  doubled DECIMAL(12,2) GENERATED ALWAYS AS (total * 2) VIRTUAL,
  shipping STRUCT(city VARCHAR, zip VARCHAR),
  PRIMARY KEY (id),
  FOREIGN KEY (account) REFERENCES app.Account (id),
  FOREIGN KEY (parent) REFERENCES app."Order" (id),
  CHECK (total >= 0)
);
CREATE UNIQUE INDEX "Email Lower" ON app.Account ((lower(email)));
CREATE INDEX order_account ON app."Order" (account);
CREATE VIEW app.totals AS SELECT account, sum(total) AS total FROM app."order" GROUP BY account;
CREATE VIEW main.big_totals AS SELECT account FROM app.totals WHERE total > 100;
CREATE VIEW main.kept AS SELECT a FROM keep;
COMMIT;
