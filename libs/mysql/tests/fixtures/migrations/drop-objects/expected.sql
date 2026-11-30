-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Dropping table audit removes all its data.
-- WARNING: Dropping table old.child removes all its data.
-- WARNING: Dropping table old.parent removes all its data.
DROP VIEW `old`.children, audit_count, audit_ids, replaced;
DROP TABLE audit, `old`.child, `old`.parent;
CREATE VIEW replaced AS SELECT id, label FROM kept;
DROP DATABASE `old`;
