CREATE TABLE parent (id integer PRIMARY KEY);
CREATE TABLE child (parent integer REFERENCES parent, CONSTRAINT owner FOREIGN KEY (parent) REFERENCES parent (id));
