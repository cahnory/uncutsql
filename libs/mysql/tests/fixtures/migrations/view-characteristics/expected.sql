-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
DROP VIEW small, positive;
CREATE SQL SECURITY INVOKER VIEW positive AS SELECT id, qty FROM items WHERE qty > 0;
CREATE VIEW small AS SELECT id, qty FROM positive WHERE qty < 100 WITH LOCAL CHECK OPTION;
