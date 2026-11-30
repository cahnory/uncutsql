-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
DROP VIEW labels;
RENAME TABLE parent TO `owner`, note TO memo;
CREATE VIEW labels AS SELECT label FROM `owner`;
