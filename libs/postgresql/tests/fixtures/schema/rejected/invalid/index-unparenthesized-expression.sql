-- An index term that is neither a column nor a function call needs parentheses.
CREATE TABLE t (a integer);
CREATE INDEX i ON t (a + 1);
