CREATE TABLE existing (id integer PRIMARY KEY);
CREATE TYPE pt AS (x integer);
CREATE TYPE plain AS RANGE (SUBTYPE = integer);
CREATE TYPE pat AS RANGE (SUBTYPE = text, SUBTYPE_OPCLASS = text_pattern_ops, COLLATION = "C");
CREATE TYPE spans AS RANGE (SUBTYPE = float8, SUBTYPE_DIFF = float8mi, MULTIRANGE_TYPE_NAME = span_set);
CREATE TYPE over_pt AS RANGE (SUBTYPE = pt);
CREATE TABLE booking (id integer PRIMARY KEY, during plain, names pat, window_ spans, windows span_set);
