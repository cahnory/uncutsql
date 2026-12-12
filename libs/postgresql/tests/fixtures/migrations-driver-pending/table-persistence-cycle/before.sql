CREATE TABLE a (id integer PRIMARY KEY, other integer);
CREATE TABLE b (id integer PRIMARY KEY, other integer REFERENCES a);
ALTER TABLE a ADD FOREIGN KEY (other) REFERENCES b;
