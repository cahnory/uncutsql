CREATE SCHEMA a;
CREATE SCHEMA b;
CREATE TABLE b.product (id integer PRIMARY KEY, name text, kind text);
CREATE STATISTICS a.item_stat ON name, kind FROM b.product;
