-- A column constraint references one column.
CREATE TABLE p (a integer, b integer, PRIMARY KEY (a, b));
CREATE TABLE c (x integer REFERENCES p (a, b));
