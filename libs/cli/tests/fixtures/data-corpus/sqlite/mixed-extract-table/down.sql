-- uncutsql-decisions: {"decisions":[{"column":"department_id","id":"[\"[\\\"main\\\",null,\\\"employees\\\"]\",\"department_id\"]","resolution":{"action":"drop"},"table":{"catalog":"main","name":"employees"}},{"id":"[\"[\\\"main\\\",null,\\\"departments\\\"]\",null]","resolution":{"action":"drop"},"table":{"catalog":"main","name":"departments"}}],"version":1}
BEGIN;
ALTER TABLE employees ADD COLUMN department text;
UPDATE employees SET department = CAST(d.name AS text) FROM departments AS d WHERE d.id = employees.department_id;
CREATE TABLE employees_new (id integer NOT NULL PRIMARY KEY, name text NOT NULL, department text);
INSERT INTO employees_new (id, name, department) SELECT id, name, department FROM employees;
DROP TABLE employees;
ALTER TABLE employees_new RENAME TO employees;
DROP TABLE departments;
COMMIT;
