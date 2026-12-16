CREATE TABLE item (id integer PRIMARY KEY, name text, price integer);
CREATE VIEW names AS SELECT id, name, price FROM item;
ALTER VIEW names ALTER COLUMN name SET DEFAULT 'unnamed';
ALTER VIEW names ALTER COLUMN price SET DEFAULT 1;
CREATE VIEW plain AS SELECT id, name FROM item;
