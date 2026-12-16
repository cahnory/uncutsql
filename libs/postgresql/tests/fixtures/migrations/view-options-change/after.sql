CREATE TABLE item (id integer PRIMARY KEY, name text, price integer);
CREATE VIEW names WITH (security_invoker = true) AS SELECT id, name FROM item;
CREATE VIEW priced AS SELECT id, price FROM item WHERE price > 0 WITH CASCADED CHECK OPTION;
CREATE VIEW both_options WITH (security_invoker = true) AS SELECT id FROM item;
