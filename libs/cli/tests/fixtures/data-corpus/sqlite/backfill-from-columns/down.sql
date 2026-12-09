-- uncutsql-decisions: {"decisions":[{"column":"display_name","id":"[\"[\\\"main\\\",null,\\\"users\\\"]\",\"display_name\"]","resolution":{"action":"drop"},"table":{"catalog":"main","name":"users"}}],"version":1}
BEGIN;
CREATE TABLE users_new (id integer NOT NULL PRIMARY KEY, first_name text NOT NULL, last_name text NOT NULL);
INSERT INTO users_new (id, first_name, last_name) SELECT id, first_name, last_name FROM users;
DROP TABLE users;
ALTER TABLE users_new RENAME TO users;
COMMIT;
