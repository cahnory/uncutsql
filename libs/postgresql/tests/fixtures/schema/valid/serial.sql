-- Every serial spelling as the type of a CREATE TABLE column, with the constraints it combines with.
CREATE SCHEMA app;
CREATE TABLE a (
  c1 smallserial,
  c2 serial2,
  c3 serial PRIMARY KEY,
  c4 serial4 NOT NULL,
  c5 bigserial UNIQUE,
  c6 serial8 CONSTRAINT c6_positive CHECK (c6 > 0)
);
CREATE TABLE app."Mixed" ("Id" serial, "Other" bigserial);
