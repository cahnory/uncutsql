CREATE TABLE item (id integer PRIMARY KEY, name text, price integer);
CREATE VIEW names AS SELECT id, name, price FROM item;
ALTER VIEW names ALTER COLUMN name SET DEFAULT 'anonymous';
ALTER VIEW names ALTER COLUMN id SET DEFAULT 0;
CREATE VIEW plain AS SELECT id, name FROM item;
CREATE VIEW fresh AS SELECT id, price FROM item;
ALTER VIEW fresh ALTER COLUMN price SET DEFAULT 10;
