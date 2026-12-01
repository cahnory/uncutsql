-- Characteristics-only changes (ADR 0020 Decision 5): positive gains SQL SECURITY INVOKER, so
-- its reader small is replaced too; small's check option becomes LOCAL; unrelated is untouched.
CREATE TABLE items (id INT PRIMARY KEY, qty INT NOT NULL);
CREATE SQL SECURITY INVOKER VIEW positive AS SELECT id, qty FROM items WHERE qty > 0;
CREATE VIEW small AS SELECT id, qty FROM positive WHERE qty < 100 WITH LOCAL CHECK OPTION;
CREATE VIEW unrelated AS SELECT id FROM items;
