CREATE SCHEMA analytics;
CREATE SCHEMA IF NOT EXISTS "Staging";

CREATE TABLE analytics.events (
  id BIGINT PRIMARY KEY,
  name VARCHAR NOT NULL
);

CREATE TABLE IF NOT EXISTS "Staging".raw_events (
  id BIGINT,
  payload BLOB
);

CREATE TABLE main.settings (
  "key" VARCHAR PRIMARY KEY,
  value VARCHAR
);
