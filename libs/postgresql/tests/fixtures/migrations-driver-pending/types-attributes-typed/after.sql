CREATE TYPE pt AS (x bigint, z integer);
CREATE TABLE spot OF pt;
CREATE TABLE tagged OF pt (x WITH OPTIONS DEFAULT 7);
