CREATE SCHEMA a;
CREATE SCHEMA b;
CREATE TABLE a.item (id integer PRIMARY KEY, name text, kind text);
CREATE STATISTICS a.item_stat ON name, kind FROM a.item;
