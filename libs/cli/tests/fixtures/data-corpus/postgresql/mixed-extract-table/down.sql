BEGIN;
ALTER TABLE employees ADD COLUMN department text;
UPDATE employees AS e SET department = d.name FROM departments AS d WHERE d.id = e.department_id;
ALTER TABLE employees DROP COLUMN department_id;
DROP TABLE departments;
COMMIT;
