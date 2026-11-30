-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Dropping table ledger removes all its data.
-- WARNING: Dropping table app.account removes all its data.
-- WARNING: Dropping table app.person removes all its data.
ALTER TABLE app.person ADD CONSTRAINT __uncutsql_guard_1 CHECK (FALSE);
ALTER TABLE app.`account` ADD CONSTRAINT __uncutsql_guard_2 CHECK (FALSE);
ALTER TABLE ledger ADD CONSTRAINT __uncutsql_guard_3 CHECK (FALSE);
DROP VIEW app.named_ids, app.named, labels;
DROP TABLE ledger, app.`account`, app.person;
DROP DATABASE app;
