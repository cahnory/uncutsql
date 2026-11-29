-- DEFAULT reads a b_expr: a following NOT NULL is a constraint, not part of the expression.
CREATE TABLE defaults (
  a integer DEFAULT 1 NOT NULL,
  b integer DEFAULT -1,
  c integer DEFAULT (1 + 2) * 3,
  d text DEFAULT 'x' || 'y',
  e timestamptz DEFAULT now(),
  f date DEFAULT CURRENT_DATE,
  g numeric DEFAULT 1.5::numeric,
  h boolean DEFAULT (1 < 2) NOT NULL,
  i text[] DEFAULT ARRAY['a', 'b'],
  j boolean DEFAULT (true AND false) NOT NULL
);
