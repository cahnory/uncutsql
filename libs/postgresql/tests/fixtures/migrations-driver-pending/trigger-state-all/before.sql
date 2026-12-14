CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE TABLE parent (id integer PRIMARY KEY, code integer, CONSTRAINT parent_code_key UNIQUE (code));
CREATE TABLE child (id integer PRIMARY KEY, parent_id integer);
