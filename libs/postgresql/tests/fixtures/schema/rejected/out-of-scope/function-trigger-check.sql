-- PostgreSQL accepts this at creation and fails at the first call.
CREATE FUNCTION trg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE TABLE t (a integer CHECK (trg() IS NULL));
