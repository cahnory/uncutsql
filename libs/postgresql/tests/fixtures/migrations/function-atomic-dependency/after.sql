CREATE TABLE item (id integer PRIMARY KEY, price integer);
CREATE TABLE sale (id integer, item_id integer REFERENCES item);
CREATE FUNCTION helper(integer) RETURNS integer LANGUAGE sql IMMUTABLE RETURN $1 * 2;
CREATE FUNCTION total() RETURNS bigint LANGUAGE sql
  BEGIN ATOMIC SELECT coalesce(sum(helper(price)), 0) FROM item JOIN sale ON sale.item_id = item.id; END;
CREATE PROCEDURE sell(i integer) LANGUAGE sql BEGIN ATOMIC INSERT INTO sale (item_id) VALUES (i); END;
