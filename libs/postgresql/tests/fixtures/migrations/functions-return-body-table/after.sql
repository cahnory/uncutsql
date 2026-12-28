CREATE TABLE keep (id integer PRIMARY KEY);
CREATE TABLE items (id integer PRIMARY KEY, price integer NOT NULL);
CREATE FUNCTION item_total() RETURNS bigint LANGUAGE sql RETURN (SELECT sum(price) FROM items);
CREATE FUNCTION item_total_twice() RETURNS bigint LANGUAGE sql RETURN item_total() * 2;
