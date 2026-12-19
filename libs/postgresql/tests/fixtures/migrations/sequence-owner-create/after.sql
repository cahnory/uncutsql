CREATE TABLE keep (id integer PRIMARY KEY);
CREATE SEQUENCE ticket_numbers;
ALTER SEQUENCE ticket_numbers SET UNLOGGED;
ALTER SEQUENCE ticket_numbers OWNER TO pg_monitor;
