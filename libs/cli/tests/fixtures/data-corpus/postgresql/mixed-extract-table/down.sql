-- uncutsql-decisions: {"decisions":[{"column":"department_id","resolution":{"action":"drop"},"table":{"name":"employees","schema":"public"}},{"resolution":{"action":"drop"},"table":{"name":"departments","schema":"public"}}],"version":1}
BEGIN;
ALTER TABLE employees ADD COLUMN department text;
UPDATE employees AS e SET department = d.name FROM departments AS d WHERE d.id = e.department_id;
ALTER TABLE employees DROP COLUMN department_id;
DROP TABLE departments;
COMMIT;
