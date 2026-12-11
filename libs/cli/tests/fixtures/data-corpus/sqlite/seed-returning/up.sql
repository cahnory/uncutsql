BEGIN;
INSERT INTO roles (id, name, description) VALUES
  (10, 'auditor', 'Read-only access to every record'),
  (11, 'billing', 'Manages invoices')
RETURNING id, name;
COMMIT;
