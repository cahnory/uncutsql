CREATE TABLE person (id integer PRIMARY KEY, first text, last text, age integer);
CREATE STATISTICS person_names ON first, last FROM person;
ALTER STATISTICS person_names SET STATISTICS 40;
CREATE STATISTICS person_expr ON (age + 1), lower(last) FROM person;
