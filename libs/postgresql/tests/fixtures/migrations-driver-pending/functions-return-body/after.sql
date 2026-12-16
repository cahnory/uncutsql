CREATE TABLE items (id integer PRIMARY KEY, price integer NOT NULL);
CREATE TYPE pair AS (a integer, b text);
CREATE FUNCTION add_up(VARIADIC nums integer[]) RETURNS integer LANGUAGE sql RETURN cardinality(nums);
CREATE FUNCTION make_pair() RETURNS pair LANGUAGE sql RETURN ROW(1, 'a')::pair;
CREATE FUNCTION total_with(extra integer DEFAULT 0) RETURNS bigint LANGUAGE sql RETURN (SELECT sum(price) FROM items) + extra;
CREATE FUNCTION counted() RETURNS integer LANGUAGE sql RETURN add_up(1, 2, 3);
