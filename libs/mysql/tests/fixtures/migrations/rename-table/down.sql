-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
DROP VIEW labels;
RENAME TABLE `owner` TO parent, memo TO note;
CREATE VIEW labels AS SELECT label FROM parent;
