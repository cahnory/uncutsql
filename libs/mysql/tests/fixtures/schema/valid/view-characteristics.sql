-- View characteristics of ADR 0020 Decision 4: SQL SECURITY and the check option levels, written
-- in the forms the model keeps (INVOKER, CASCADED, LOCAL) and the forms it omits (DEFINER).
CREATE TABLE items (
  id INT NOT NULL PRIMARY KEY,
  qty INT NOT NULL
);

CREATE SQL SECURITY INVOKER VIEW positive AS SELECT id, qty FROM items WHERE qty > 0;

CREATE SQL SECURITY DEFINER VIEW small AS
  SELECT id, qty FROM positive WHERE qty < 100 WITH LOCAL CHECK OPTION;

CREATE VIEW checked AS SELECT id, qty FROM positive WITH CHECK OPTION;

CREATE SQL SECURITY INVOKER VIEW guarded AS
  SELECT id, qty FROM small WITH CASCADED CHECK OPTION;
