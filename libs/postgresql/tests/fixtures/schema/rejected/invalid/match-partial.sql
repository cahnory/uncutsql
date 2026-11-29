-- PostgreSQL rejects MATCH PARTIAL ("not yet implemented"), so it is invalid, not out of scope.
CREATE TABLE p (id integer PRIMARY KEY);
CREATE TABLE c (p_id integer REFERENCES p MATCH PARTIAL);
