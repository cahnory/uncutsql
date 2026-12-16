CREATE TABLE existing (id integer PRIMARY KEY);
CREATE TYPE pt AS (x integer, y integer);
CREATE TYPE a_seg AS (a pt, b pt);
CREATE TYPE opaque_one;
CREATE TABLE shape (id integer PRIMARY KEY, s a_seg);
CREATE TABLE points OF pt;
