CREATE TYPE pt AS (x integer, y integer);
CREATE TABLE spot OF pt;
CREATE TABLE tagged OF pt (x WITH OPTIONS DEFAULT 7);
