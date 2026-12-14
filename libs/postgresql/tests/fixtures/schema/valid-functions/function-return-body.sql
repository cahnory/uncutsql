-- SQL-standard RETURN bodies: parameters, a relation, a row cast and a function it calls.
CREATE SCHEMA app;
CREATE TYPE app.pair AS (a integer, b text);
CREATE TABLE app.items (id integer PRIMARY KEY, price integer NOT NULL);
CREATE FUNCTION app.add_one(a integer) RETURNS integer LANGUAGE sql RETURN a + 1;
CREATE FUNCTION app.make_pair() RETURNS app.pair LANGUAGE sql RETURN ROW(1, 'a')::app.pair;
CREATE FUNCTION app.total() RETURNS bigint LANGUAGE sql RETURN (SELECT sum(price) FROM app.items);
CREATE FUNCTION app.next_total() RETURNS bigint LANGUAGE sql RETURN app.total() + 1;
