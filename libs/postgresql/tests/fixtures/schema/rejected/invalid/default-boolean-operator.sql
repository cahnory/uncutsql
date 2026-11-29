-- DEFAULT reads a b_expr: AND needs parentheses.
CREATE TABLE t (a boolean DEFAULT true AND false);
