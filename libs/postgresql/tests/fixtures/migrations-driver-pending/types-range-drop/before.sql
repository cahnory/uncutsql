CREATE TABLE existing (id integer PRIMARY KEY);
CREATE TYPE plain AS RANGE (SUBTYPE = integer);
CREATE TYPE spans AS RANGE (SUBTYPE = float8, SUBTYPE_DIFF = float8mi, MULTIRANGE_TYPE_NAME = span_set);
CREATE TABLE booking (id integer PRIMARY KEY, during plain, windows span_set);
