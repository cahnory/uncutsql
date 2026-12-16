CREATE TABLE existing (id integer PRIMARY KEY);
CREATE TYPE pt AS (x integer, y integer);
CREATE TYPE a_seg AS (a pt, b pt);
CREATE TYPE nothing AS ();
CREATE TABLE shape (id integer PRIMARY KEY, p pt, s a_seg);
