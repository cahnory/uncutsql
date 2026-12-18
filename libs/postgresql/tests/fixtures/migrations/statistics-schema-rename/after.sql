CREATE SCHEMA b;
CREATE TABLE b.item (id integer PRIMARY KEY, name text, kind text);
CREATE STATISTICS b.item_stat ON name, kind FROM b.item;
ALTER STATISTICS b.item_stat SET STATISTICS 9;
