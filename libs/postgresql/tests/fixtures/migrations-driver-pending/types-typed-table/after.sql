CREATE TABLE existing (id integer PRIMARY KEY);
CREATE TYPE pt AS (x integer, y integer);
CREATE TABLE points OF pt (x WITH OPTIONS NOT NULL DEFAULT 0, PRIMARY KEY (x, y));
