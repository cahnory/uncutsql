CREATE TABLE parent (id integer PRIMARY KEY);
CREATE TABLE child (id integer PRIMARY KEY, parent_id integer REFERENCES parent (id));
ALTER TABLE parent DISABLE TRIGGER ALL;
ALTER TABLE child DISABLE TRIGGER ALL;
