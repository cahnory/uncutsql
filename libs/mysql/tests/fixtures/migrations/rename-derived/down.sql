-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
RENAME TABLE invoices TO orders;
