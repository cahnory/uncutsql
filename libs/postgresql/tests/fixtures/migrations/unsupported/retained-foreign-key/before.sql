CREATE SCHEMA app;
CREATE TABLE app.parent (id integer PRIMARY KEY);
CREATE TABLE child (parent integer REFERENCES app.parent, CONSTRAINT owner FOREIGN KEY (parent) REFERENCES app.parent (id));
