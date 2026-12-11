// ON CONFLICT targets over one structure, checked by the replay and on PostgreSQL (`native/`).

export const arbiterSetup = `CREATE TABLE p (id integer PRIMARY KEY);
CREATE TABLE t (
  a integer PRIMARY KEY,
  b text NOT NULL,
  c text COLLATE "C",
  d integer CONSTRAINT d_positive CHECK (d > 0),
  e integer REFERENCES p,
  f integer,
  g integer,
  CONSTRAINT t_f_g UNIQUE (f, g)
);
CREATE UNIQUE INDEX t_lower ON t (lower(b), a);
CREATE UNIQUE INDEX t_pattern ON t (b text_pattern_ops);
CREATE UNIQUE INDEX t_c ON t (c);
CREATE UNIQUE INDEX t_d ON t (d) WHERE d > 0;
CREATE INDEX t_e ON t (e);
`;

export const arbiters: readonly string[] = [
  "(a)",
  "(a, a)",
  "((t.a))",
  "(a int4_ops)",
  "(g, f)",
  "(a, lower(b))",
  "((lower(t.b)), a)",
  "(b)",
  "(b text_pattern_ops)",
  "(b varchar_pattern_ops)",
  '(c COLLATE "C")',
  "(d) WHERE d > 0",
  "(a) WHERE d > 0",
  "ON CONSTRAINT t_pkey",
  "ON CONSTRAINT t_f_g",
];

const noMatch = "there is no unique or exclusion constraint matching the ON CONFLICT specification";
const noIndex = "constraint in ON CONFLICT clause has no associated index";

/** The target, then the diagnostic code and PostgreSQL's message. */
export const refusedArbiters: readonly (readonly [string, string, string])[] = [
  ["(e)", "IncompatibleChange", noMatch],
  ["(f)", "IncompatibleChange", noMatch],
  ["(d)", "IncompatibleChange", noMatch],
  ["(lower(b))", "IncompatibleChange", noMatch],
  ["(upper(b), a)", "IncompatibleChange", noMatch],
  ["(b text_ops)", "IncompatibleChange", noMatch],
  ['(b COLLATE "C")', "IncompatibleChange", noMatch],
  ["ON CONSTRAINT nope", "UndeclaredConstraint", 'constraint "nope" for table "t" does not exist'],
  ["ON CONSTRAINT t_c", "UndeclaredConstraint", 'constraint "t_c" for table "t" does not exist'],
  ["ON CONSTRAINT d_positive", "IncompatibleChange", noIndex],
  ["ON CONSTRAINT t_e_fkey", "IncompatibleChange", noIndex],
  ["ON CONSTRAINT t_b_not_null", "IncompatibleChange", noIndex],
];
