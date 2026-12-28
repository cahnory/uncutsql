// The scripts of `copy.test.ts`, which `native/copy.ts` also runs on PostgreSQL 18: each refused
// statement with the diagnostic code and message replay gives it (ADR 0075 Decision 8.4).

export const setup = [
  "CREATE TABLE t (a integer, b text, g integer GENERATED ALWAYS AS (a) STORED)",
  "INSERT INTO t VALUES (1, 'x')",
];

const relations = [
  ...setup,
  "CREATE VIEW v AS SELECT a FROM t",
  "CREATE MATERIALIZED VIEW m AS SELECT a FROM t",
  "CREATE MATERIALIZED VIEW e AS SELECT a FROM t WITH NO DATA",
  "CREATE SEQUENCE s",
  "CREATE INDEX i ON t (a)",
  "CREATE TYPE c AS (a integer)",
  "CREATE TABLE p (a integer) PARTITION BY RANGE (a)",
  "CREATE FOREIGN DATA WRAPPER w",
  "CREATE SERVER r FOREIGN DATA WRAPPER w",
  "CREATE FOREIGN TABLE f (a integer) SERVER r",
];

const temporaryView = ["CREATE TEMP VIEW tv AS SELECT 1 AS a"];

export interface Refused {
  readonly code: string;
  readonly message: string;
  readonly script: readonly string[];
}

const on = (before: readonly string[], relation: string) => {
  return (statement: string, message: string, code = "IncompatibleChange"): Refused => ({
    code,
    message: `${relation}: ${message}`,
    script: [...before, statement],
  });
};

const wrongKind = "WrongObjectKind";
const unknown = "UndeclaredColumn";
const twice = "DuplicateColumn";

export const relationRefusals: readonly Refused[] = [
  on(relations, "COPY public.v")("COPY v TO STDOUT", 'cannot copy from view "v"', wrongKind),
  on(relations, "COPY public.v")(
    "COPY v (z) TO STDOUT",
    'column "z" of relation "v" does not exist',
    unknown,
  ),
  on(relations, "COPY public.e")(
    "COPY e TO STDOUT",
    'cannot copy from unpopulated materialized view "e"',
  ),
  on(relations, "COPY public.s")("COPY s TO STDOUT", 'cannot copy from sequence "s"', wrongKind),
  on(relations, "COPY public.i")("COPY i TO STDOUT", 'cannot open relation "i"', wrongKind),
  on(relations, "COPY public.c")("COPY c TO STDOUT", 'cannot open relation "c"', wrongKind),
  on(relations, "COPY public.p")(
    "COPY p TO STDOUT",
    'cannot copy from partitioned table "p"',
    wrongKind,
  ),
  on(relations, "COPY public.f")(
    "COPY f TO STDOUT",
    'cannot copy from foreign table "f"',
    wrongKind,
  ),
  on(relations, "COPY public.n")(
    "COPY n TO STDOUT",
    'relation "n" does not exist',
    "UndeclaredTable",
  ),
  on(relations, "COPY public.t")(
    "COPY t (z) TO STDOUT",
    'column "z" of relation "t" does not exist',
    unknown,
  ),
  on(relations, "COPY public.t")(
    "COPY t (a, a) TO STDOUT",
    'column "a" specified more than once',
    twice,
  ),
  on(relations, "COPY public.t")("COPY t (g) TO STDOUT", 'column "g" is a generated column'),
  on(temporaryView, "COPY pg_temp.tv")(
    "COPY tv TO STDOUT",
    'cannot copy from view "tv"',
    wrongKind,
  ),
  on(temporaryView, "COPY pg_temp.tv")(
    "COPY tv (z) TO STDOUT",
    'column "z" of relation "tv" does not exist',
    unknown,
  ),
];

const option = on(setup, "COPY public.t");
const to = (options: string, message: string, code?: string) =>
  option(`COPY t TO STDOUT WITH (${options})`, message, code);
const from = (options: string, message: string, code?: string) =>
  option(`COPY t FROM STDIN WITH (${options})`, message, code);
const only = (name: string) => `COPY ${name} requires CSV mode`;
const binary = (name: string) => `cannot specify ${name} in BINARY mode`;
const newline = (what: string) => `COPY ${what} cannot use newline or carriage return`;

export const optionRefusals: readonly Refused[] = [
  to("HEADER match", 'cannot use "match" with HEADER in COPY TO'),
  to("ON_ERROR ignore", "COPY ON_ERROR cannot be used with COPY TO"),
  to("ENCODING 'nope'", 'argument to option "encoding" must be a valid encoding name'),
  to("FORMAT binary, DELIMITER ','", binary("DELIMITER")),
  to("FORMAT binary, NULL ''", binary("NULL")),
  from("FORMAT binary, DEFAULT 'd'", binary("DEFAULT")),
  to("DELIMITER 'ab'", "COPY delimiter must be a single one-byte character"),
  to("DELIMITER 'é'", "COPY delimiter must be a single one-byte character"),
  to("DELIMITER E'\\n'", "COPY delimiter cannot be newline or carriage return"),
  to("NULL E'\\r'", newline("null representation")),
  from("DEFAULT E'\\n'", newline("default representation")),
  to("DELIMITER 'a'", 'COPY delimiter cannot be "a"'),
  to("FORMAT binary, HEADER", binary("HEADER")),
  to("QUOTE '\"'", only("QUOTE")),
  to("FORMAT csv, QUOTE 'ab'", "COPY quote must be a single one-byte character"),
  to("FORMAT csv, DELIMITER '\"'", "COPY delimiter and quote must be different"),
  to("ESCAPE '\\'", only("ESCAPE")),
  to("FORMAT csv, ESCAPE 'ab'", "COPY escape must be a single one-byte character"),
  to("FORCE_QUOTE *", only("FORCE_QUOTE")),
  from("FORMAT csv, FORCE_QUOTE *", "COPY FORCE_QUOTE cannot be used with COPY FROM"),
  from("FORCE_NOT_NULL (a)", only("FORCE_NOT_NULL")),
  to("FORMAT csv, FORCE_NOT_NULL (a)", "COPY FORCE_NOT_NULL cannot be used with COPY TO"),
  from("FORCE_NULL (a)", only("FORCE_NULL")),
  to("FORMAT csv, FORCE_NULL (a)", "COPY FORCE_NULL cannot be used with COPY TO"),
  to("NULL E'\\t'", "COPY delimiter character must not appear in the NULL specification"),
  to("FORMAT csv, NULL '\"'", "CSV quote character must not appear in the NULL specification"),
  to("FREEZE", "COPY FREEZE cannot be used with COPY TO"),
  to("DEFAULT 'd'", "COPY DEFAULT cannot be used with COPY TO"),
  from("DEFAULT E'\\t'", "COPY delimiter character must not appear in the DEFAULT specification"),
  from(
    "FORMAT csv, DEFAULT '\"'",
    "CSV quote character must not appear in the DEFAULT specification",
  ),
  from("DEFAULT '\\N'", "NULL specification and DEFAULT specification cannot be the same"),
  from("FORMAT binary, ON_ERROR ignore", "only ON_ERROR STOP is allowed in BINARY mode"),
  from("REJECT_LIMIT 1", "COPY REJECT_LIMIT requires ON_ERROR to be set to IGNORE"),
  to("REJECT_LIMIT 1", "COPY REJECT_LIMIT requires ON_ERROR to be set to IGNORE"),
  to("FORMAT csv, FORCE_QUOTE (z)", 'column "z" of relation "t" does not exist', unknown),
  to("FORMAT csv, FORCE_QUOTE (g)", 'column "g" is a generated column'),
  to("FORMAT csv, FORCE_QUOTE (a, a)", 'column "a" specified more than once', twice),
  from("FORMAT csv, FORCE_NULL (z)", 'column "z" of relation "t" does not exist', unknown),
  option(
    "COPY t (a) TO STDOUT WITH (FORMAT csv, FORCE_QUOTE (b))",
    'FORCE_QUOTE column "b" not referenced by COPY',
  ),
  option(
    "COPY t (a) FROM STDIN WITH (FORMAT csv, FORCE_NOT_NULL (b))",
    'FORCE_NOT_NULL column "b" not referenced by COPY',
  ),
  option(
    "COPY t (a) FROM STDIN WITH (FORMAT csv, FORCE_NULL (b))",
    'FORCE_NULL column "b" not referenced by COPY',
  ),
];

const rule = (definition: string, statement: string, message: string): Refused => ({
  code: "IncompatibleChange",
  message: `COPY: ${message}`,
  script: [...setup, "CREATE TABLE u (a integer)", `CREATE RULE r AS ${definition}`, statement],
});
const inserted = "COPY (INSERT INTO t (a) VALUES (2) RETURNING a) TO STDOUT";

export const queryRefusals: readonly Refused[] = [
  ...["INSERT INTO t (a) VALUES (2)", "UPDATE t SET b = 'y'", "DELETE FROM t"].map(
    (query): Refused => ({
      code: "IncompatibleChange",
      message: "COPY: COPY query must have a RETURNING clause",
      script: [...setup, `COPY (${query}) TO STDOUT`],
    }),
  ),
  {
    code: "IncompatibleChange",
    message: "COPY: COPY (SELECT INTO) is not supported",
    script: [...setup, "COPY (SELECT a INTO n FROM t) TO STDOUT"],
  },
  rule(
    "ON INSERT TO t DO INSTEAD NOTHING",
    "COPY (INSERT INTO t (a) VALUES (2)) TO STDOUT",
    "DO INSTEAD NOTHING rules are not supported for COPY",
  ),
  rule(
    "ON DELETE TO t DO ALSO INSERT INTO u VALUES (old.a)",
    "COPY (DELETE FROM t RETURNING a) TO STDOUT",
    "DO ALSO rules are not supported for COPY",
  ),
  rule(
    "ON DELETE TO t WHERE old.a > 0 DO INSTEAD DELETE FROM u",
    "COPY (DELETE FROM t) TO STDOUT",
    "conditional DO INSTEAD rules are not supported for COPY",
  ),
  rule(
    "ON DELETE TO t DO INSTEAD (DELETE FROM u; DELETE FROM u)",
    "COPY (DELETE FROM t) TO STDOUT",
    "multi-statement DO INSTEAD rules are not supported for COPY",
  ),
  {
    code: "UndeclaredColumn",
    message: 'COPY: column "z" does not exist',
    script: [...setup, "COPY (SELECT a FROM t) TO STDOUT WITH (FORMAT csv, FORCE_QUOTE (z))"],
  },
];

/** `COPY … FROM` of no rows, which runs on PostgreSQL. */
const copied = (relation = "t", options = "") =>
  `COPY ${relation} FROM PROGRAM 'true'${options === "" ? "" : ` WITH (${options})`}`;
const where = (condition: string) => `${copied()} WHERE ${condition}`;
const triggerFunction =
  "CREATE FUNCTION g() RETURNS trigger LANGUAGE plpgsql AS 'begin return new; end'";
const trigger = "CREATE TRIGGER x INSTEAD OF INSERT ON v FOR EACH ROW EXECUTE FUNCTION g()";
const view = "CREATE VIEW v AS SELECT a FROM t";

/** A refusal whose message names no relation. */
const unnamed = (statement: string, message: string): Refused => ({
  code: "IncompatibleChange",
  message,
  script: [...setup, statement],
});

export const fromRefusals: readonly Refused[] = [
  on(relations, "COPY public.v")(copied("v"), 'cannot copy to view "v"', wrongKind),
  on(relations, "COPY public.v")(
    "COPY v (z) FROM STDIN",
    'column "z" of relation "v" does not exist',
    unknown,
  ),
  on(temporaryView, "COPY pg_temp.tv")(copied("tv"), 'cannot copy to view "tv"', wrongKind),
  on(relations, "COPY public.m")(copied("m"), 'cannot copy to materialized view "m"', wrongKind),
  on(relations, "COPY public.s")(copied("s"), 'cannot copy to sequence "s"', wrongKind),
  on(relations, "COPY public.i")(copied("i"), 'cannot open relation "i"', wrongKind),
  on(relations, "COPY public.c")(copied("c"), 'cannot open relation "c"', wrongKind),
  on(relations, "COPY public.n")(copied("n"), 'relation "n" does not exist', "UndeclaredTable"),
  option(copied("t (z)"), 'column "z" of relation "t" does not exist', unknown),
  option(copied("t (a, a)"), 'column "a" specified more than once', twice),
  option(copied("t (g)"), 'column "g" is a generated column'),
  option(where("g > 0"), "generated columns are not supported in COPY FROM WHERE conditions"),
  option(
    where("t IS NOT NULL"),
    "generated columns are not supported in COPY FROM WHERE conditions",
  ),
  ...["a > (SELECT 1)", "EXISTS (SELECT 1)", "a IN (SELECT 1)"].map((condition) =>
    option(where(condition), "cannot use subquery in COPY FROM WHERE condition"),
  ),
  option(
    where("generate_series(1, 2) > 0"),
    "set-returning functions are not allowed in COPY FROM WHERE conditions",
  ),
  unnamed(
    where("count(*) > 0"),
    "aggregate functions are not allowed in COPY FROM WHERE conditions",
  ),
  unnamed(
    where("row_number() OVER () > 0"),
    "window functions are not allowed in COPY FROM WHERE conditions",
  ),
  unnamed(where("$1 > 0"), "there is no parameter $1"),
  {
    code: "ReadOnlyTransaction",
    message: "cannot execute COPY FROM in a read-only transaction",
    script: [...setup, "BEGIN READ ONLY", copied("t", "QUOTE 'x'")],
  },
];

export const fromAccepted: readonly (readonly string[])[] = [
  [...setup, copied()],
  [...setup, copied("t (b)", "FORMAT csv, ON_ERROR ignore, FREEZE false")],
  [...setup, where("a > 0 AND public.t.b <> '' AND ctid IS NOT NULL AND random() < 1")],
  [...setup, view, triggerFunction, trigger, copied("v")],
  [...setup, "CREATE TEMPORARY TABLE x (a integer)", "BEGIN READ ONLY", copied("x"), "COMMIT"],
  [...relations, copied("p")],
];

const freeze = (relation = "t") => copied(relation, "FREEZE");
const created = "CREATE TABLE t (a integer, b text)";
const after = (...statements: readonly string[]) => [created, "BEGIN", ...statements, freeze()];
const children = "CREATE TABLE c () INHERITS (t)";
const partitions = [
  "CREATE TABLE p (a integer) PARTITION BY RANGE (a)",
  "CREATE TABLE q PARTITION OF p FOR VALUES FROM (0) TO (9)",
];

const notFresh =
  "cannot perform COPY FREEZE because the table was not created or truncated in the current subtransaction";
const stale = (script: readonly string[], relation = "t"): Refused => ({
  code: "IncompatibleChange",
  message: `COPY public.${relation}: ${notFresh}`,
  script,
});

export const freezeRefusals: readonly Refused[] = [
  stale([created, freeze()]),
  stale(["BEGIN", created, "SAVEPOINT s", freeze()]),
  stale(["BEGIN", created, "SAVEPOINT s", "ROLLBACK TO s", freeze()]),
  stale(after("SAVEPOINT s", "TRUNCATE t", "ROLLBACK TO s")),
  stale(after("TRUNCATE t", "SAVEPOINT s")),
  stale(after("TRUNCATE t", "COMMIT AND CHAIN")),
  stale(after("TRUNCATE t", "COMMIT", "BEGIN")),
  ...[
    "ADD COLUMN c integer",
    "ADD COLUMN c integer DEFAULT 1",
    "ADD PRIMARY KEY (a)",
    "SET LOGGED",
    "SET ACCESS METHOD heap",
  ].map((action) => stale(after(`ALTER TABLE t ${action}`))),
  stale([created, children, "BEGIN", "TRUNCATE ONLY t", freeze("c")], "c"),
  stale([created, triggerFunction, view, trigger, "BEGIN", freeze("v")], "v"),
  {
    code: "IncompatibleChange",
    message: "COPY public.p: cannot perform COPY FREEZE on a partitioned table",
    script: ["BEGIN", partitions[0]!, freeze("p")],
  },
  {
    code: "IncompatibleChange",
    message: "COPY public.f: cannot perform COPY FREEZE on a foreign table",
    script: [
      "CREATE FOREIGN DATA WRAPPER w",
      "CREATE SERVER r FOREIGN DATA WRAPPER w",
      "BEGIN",
      "CREATE FOREIGN TABLE f (a integer) SERVER r",
      freeze("f"),
    ],
  },
];

export const freezeAccepted: readonly (readonly string[])[] = [
  ["BEGIN", created, freeze(), "COMMIT"],
  ["BEGIN", "SAVEPOINT s", created, freeze()],
  ["BEGIN", "SAVEPOINT s", created, "RELEASE s", freeze()],
  after("TRUNCATE t"),
  after("SAVEPOINT s", "TRUNCATE t", "RELEASE s"),
  ...[
    "ALTER COLUMN a TYPE bigint",
    "ADD COLUMN c double precision DEFAULT random()",
    "ADD COLUMN c serial",
    "ADD COLUMN c integer GENERATED ALWAYS AS IDENTITY",
    "ADD COLUMN c integer GENERATED ALWAYS AS (a) STORED",
    "SET UNLOGGED",
  ].map((action) => after(`ALTER TABLE t ${action}`)),
  ["BEGIN", created, "ALTER TABLE t RENAME TO u", freeze("u")],
  ["BEGIN", created, "CREATE SCHEMA s", "ALTER TABLE t SET SCHEMA s", freeze("s.t")],
  ["BEGIN", "CREATE TABLE t AS SELECT 1 AS a", freeze()],
  ["BEGIN", "SELECT 1 AS a INTO t", freeze()],
  ["BEGIN", "CREATE TEMPORARY TABLE t (a integer)", freeze()],
  ["CREATE TEMPORARY TABLE t (a integer)", "BEGIN", "TRUNCATE t", freeze()],
  [created, children, "BEGIN", "TRUNCATE t", freeze("c")],
  [created, children, "BEGIN", "ALTER TABLE t ALTER COLUMN a TYPE bigint", freeze("c")],
  [
    "CREATE TABLE p (a integer PRIMARY KEY)",
    "CREATE TABLE t (a integer REFERENCES p)",
    "BEGIN",
    "TRUNCATE p CASCADE",
    freeze(),
  ],
  [...partitions, "BEGIN", "TRUNCATE p", freeze("q")],
  [created, triggerFunction, "BEGIN", view, trigger, freeze("v")],
];

/** Statements PostgreSQL runs, which replay accepts. */
export const accepted: readonly (readonly string[])[] = [
  [...setup, "COPY t TO STDOUT"],
  [...setup, "COPY t (b, a) TO STDOUT WITH (FORMAT csv, HEADER, FORCE_QUOTE (a))"],
  [...setup, "COPY t TO STDOUT WITH (FORMAT binary, ENCODING 'utf-8', LOG_VERBOSITY verbose)"],
  [...relations, "COPY m TO STDOUT"],
  [...relations, "COPY (SELECT a FROM p) TO STDOUT"],
  [...relations, "COPY (SELECT a FROM v) TO STDOUT"],
  [...setup, "COPY (VALUES (1)) TO STDOUT"],
  [...setup, "COPY (DELETE FROM t RETURNING a) TO STDOUT"],
  [...setup, "COPY (INSERT INTO t (a) VALUES (2) RETURNING *) TO STDOUT"],
  [
    ...setup,
    "CREATE TABLE u (a integer)",
    "CREATE RULE r AS ON INSERT TO t DO INSTEAD INSERT INTO u VALUES (new.a) RETURNING u.a, ''::text, 0",
    inserted,
  ],
  [...setup, "CREATE TEMPORARY TABLE x (a integer)", "COPY x TO STDOUT"],
  [...setup, "BEGIN READ ONLY", "COPY t TO STDOUT", "COMMIT"],
];

/** Refusals that other readers of a statement give, through the query `COPY` runs. */
export const readerRefusals: readonly Refused[] = [
  {
    code: "ReadOnlyTransaction",
    message: "cannot execute DELETE in a read-only transaction",
    script: [...setup, "BEGIN READ ONLY", "COPY (DELETE FROM t RETURNING a) TO STDOUT"],
  },
  {
    code: "IncompatibleChange",
    message: "there is no parameter $1",
    script: [...setup, "COPY (SELECT $1) TO STDOUT"],
  },
  {
    code: "ReadOnlyTransaction",
    message: "cannot execute SELECT FOR UPDATE in a read-only transaction",
    script: [...setup, "BEGIN READ ONLY", "COPY (SELECT a FROM t FOR UPDATE) TO STDOUT"],
  },
];
