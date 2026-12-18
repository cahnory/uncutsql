CREATE TABLE people (id integer PRIMARY KEY, given text, family text, age integer);
CREATE STATISTICS person_names ON given, family FROM people;
ALTER STATISTICS person_names SET STATISTICS 40;
CREATE STATISTICS person_expr ON (age + 1), lower(family) FROM people;
