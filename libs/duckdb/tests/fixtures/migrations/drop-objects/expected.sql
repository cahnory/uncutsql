-- WARNING: Dropping table main.audit removes all its data.
-- WARNING: Dropping table app.grandchild removes all its data.
-- WARNING: Dropping table app.child removes all its data.
-- WARNING: Dropping table app.parent removes all its data.
BEGIN;
DROP VIEW main.child_ids;
DROP VIEW app.children;
DROP VIEW main.old_kept;
DROP TABLE main.audit;
DROP TABLE app.grandchild;
DROP TABLE app.child;
DROP TABLE app.parent;
DROP SCHEMA app;
COMMIT;
