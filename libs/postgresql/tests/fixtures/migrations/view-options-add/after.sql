CREATE TABLE item (id integer PRIMARY KEY, name text, price integer);
CREATE VIEW names WITH (security_barrier = true, security_invoker = true) AS SELECT id, name FROM item;
CREATE VIEW priced AS SELECT id, price FROM item WHERE price > 0 WITH LOCAL CHECK OPTION;
CREATE VIEW fresh WITH (security_invoker = true) AS SELECT id FROM item WHERE id > 1 WITH CASCADED CHECK OPTION;
