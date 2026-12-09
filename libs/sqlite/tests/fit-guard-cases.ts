// One case per row of the MayNotFit table in `DEVELOPMENT.md`: what the hook answers and what the
// engine does. Shared by `fit-guard.test.ts` and `conformance/fit-guard.ts`.
import { Effect } from "effect";

import { checkDataFlows } from "@uncutsql/core";
import type { FitGuardAnswer } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

export interface FitGuardCase {
  /** What the refusal names; absent when the hook answers that no guard is needed. */
  readonly coercion?: RegExp;
  /** The error, or `quote` of each `t.w` after the statement. */
  readonly engine: RegExp | readonly string[];
  readonly name: string;
  /** `s.v` feeds the write into `t.w`. */
  readonly schema: string;
  readonly seed: string;
  readonly statement: string;
  /** A known literal that core decides before the hook is asked; the engine still decides the value. */
  readonly unasked?: true;
}

const tables = (source: string, target: string, options = "") =>
  `CREATE TABLE s (v ${source}); CREATE TABLE t (w ${target})${options};`;
const row = (value: string) => `INSERT INTO s VALUES (${value});`;
const copy = "INSERT INTO t (w) SELECT v FROM s;";
/** `likely` returns its argument, and is not modeled: the source may be any value. */
const anything = "INSERT INTO t (w) SELECT likely(v) FROM s;";

const numeric = /numeric affinity stores text that spells a number/;
const strictInteger = /a STRICT INTEGER column stores text that spells a whole number/;
const realText = /REAL affinity stores text that spells a number/;
const realRounding = /REAL affinity rounds integers beyond 2\^53/;
const textNumber = /TEXT affinity stores a number as its text/;
const replaced = /ON CONFLICT REPLACE stores the default/;
const skipped = /ON CONFLICT IGNORE skips the row/;
const notNull = /NOT NULL constraint failed: t\.w/;
const beyond = "9007199254740993";
const rounded = ["9007199254740992.0"];

/** A nullable `TEXT` copy into `w TEXT <constraint>`. */
const nulled = (
  name: string,
  constraint: string,
  outcome: Pick<FitGuardCase, "coercion" | "engine">,
  statement = copy,
): FitGuardCase => ({
  ...outcome,
  name,
  schema: tables("TEXT", `TEXT ${constraint}`),
  seed: row("NULL"),
  statement,
});

const insertOr = (verb: string) => `INSERT OR ${verb} INTO t (w) SELECT v FROM s;`;

const values: readonly FitGuardCase[] = (
  [
    ["TEXT into INTEGER", "TEXT", "INTEGER", "", "'0012'", numeric, ["12"]],
    ["TEXT into NUMERIC", "TEXT", "NUMERIC", "", "'1e2'", numeric, ["100"]],
    ["TEXT into REAL", "TEXT", "REAL", "", "'0012'", realText, ["12.0"]],
    ["INTEGER into REAL", "INTEGER", "REAL", "", beyond, realRounding, rounded],
    ["INTEGER into TEXT", "INTEGER", "TEXT", "", "12", textNumber, ["'12'"]],
    ["REAL into TEXT", "REAL", "TEXT", "", "0.5", textNumber, ["'0.5'"]],
    ["TEXT into STRICT INTEGER", "TEXT", "INTEGER", " STRICT", "'12'", strictInteger, ["12"]],
    ["TEXT into STRICT INT", "TEXT", "INT", " STRICT", "'12'", strictInteger, ["12"]],
    ["TEXT into STRICT REAL", "TEXT", "REAL", " STRICT", "'12'", realText, ["12.0"]],
    ["INTEGER into STRICT REAL", "INTEGER", "REAL", " STRICT", beyond, realRounding, rounded],
    ["INTEGER into STRICT TEXT", "INTEGER", "TEXT", " STRICT", "12", textNumber, ["'12'"]],
    ["TEXT into the rowid", "TEXT", "INTEGER PRIMARY KEY", "", "'12'", numeric, ["12"]],
    [
      "REAL into STRICT INTEGER, a fraction",
      "REAL",
      "INTEGER",
      " STRICT",
      "1.5",
      undefined,
      /cannot store REAL value in INTEGER column/,
    ],
    ["REAL into STRICT INTEGER, whole", "REAL", "INTEGER", " STRICT", "2.0", undefined, ["2"]],
    [
      "REAL into the rowid",
      "REAL",
      "INTEGER PRIMARY KEY",
      "",
      "1.5",
      undefined,
      /datatype mismatch/,
    ],
    [
      "BLOB into STRICT TEXT",
      "TEXT",
      "TEXT",
      " STRICT",
      "x'00'",
      undefined,
      /cannot store BLOB value in TEXT column/,
    ],
    [
      "TEXT into STRICT BLOB",
      "TEXT",
      "BLOB",
      " STRICT",
      "'a'",
      undefined,
      /cannot store TEXT value in BLOB column/,
    ],
  ] as const
).map(([name, source, target, options, value, coercion, engine]) => ({
  ...(coercion ? { coercion } : {}),
  engine,
  name,
  schema: tables(source, target, options),
  seed: row(value),
  statement: copy,
}));

const unknown: readonly FitGuardCase[] = (
  [
    ["INTEGER", "", "'0012'", numeric, ["12"]],
    ["NUMERIC", "", "'0012'", numeric, ["12"]],
    ["REAL", "", beyond, realRounding, rounded],
    ["TEXT", "", "12", textNumber, ["'12'"]],
    ["INTEGER", " STRICT", "'12'", strictInteger, ["12"]],
    ["REAL", " STRICT", "'12'", realText, ["12.0"]],
    ["TEXT", " STRICT", "12", textNumber, ["'12'"]],
    ["BLOB", " STRICT", "'a'", undefined, /cannot store TEXT value in BLOB column/],
  ] as const
).map(([target, options, value, coercion, engine]) => ({
  ...(coercion ? { coercion } : {}),
  engine,
  name: `any value into${options} ${target}`,
  schema: tables("BLOB", target, options),
  seed: row(value),
  statement: anything,
}));

// Values that are known not to be numeric text, or are blobs: the engine refuses them loudly.
const kinds: readonly FitGuardCase[] = [
  {
    engine: /cannot store TEXT value in INTEGER column/,
    name: "CURRENT_DATE into STRICT INTEGER",
    schema: tables("BLOB", "INTEGER", " STRICT"),
    seed: row("1"),
    statement: "INSERT INTO t (w) VALUES (CURRENT_DATE);",
  },
  {
    engine: /cannot store TEXT value in REAL column/,
    name: "CURRENT_DATE into STRICT REAL",
    schema: tables("BLOB", "REAL", " STRICT"),
    seed: row("1"),
    statement: "INSERT INTO t (w) VALUES (CURRENT_DATE);",
  },
  {
    engine: /datatype mismatch/,
    name: "CURRENT_DATE into the rowid",
    schema: tables("BLOB", "INTEGER PRIMARY KEY"),
    seed: row("1"),
    statement: "INSERT INTO t (w) VALUES (CURRENT_DATE);",
  },
  {
    engine: /cannot store BLOB value in INTEGER column/,
    name: "a blob into STRICT INTEGER",
    schema: tables("BLOB", "INTEGER", " STRICT"),
    seed: row("1"),
    statement: "INSERT INTO t (w) VALUES (x'00');",
    unasked: true,
  },
  {
    engine: /cannot store BLOB value in REAL column/,
    name: "a blob into STRICT REAL",
    schema: tables("BLOB", "REAL", " STRICT"),
    seed: row("1"),
    statement: "INSERT INTO t (w) VALUES (x'00');",
    unasked: true,
  },
  {
    engine: /datatype mismatch/,
    name: "a blob into the rowid",
    schema: tables("BLOB", "INTEGER PRIMARY KEY"),
    seed: row("1"),
    statement: "INSERT INTO t (w) VALUES (x'00');",
    unasked: true,
  },
];

export const fitGuardCases: readonly FitGuardCase[] = [
  ...values,
  ...unknown,
  ...kinds,
  {
    engine: ["1.0"],
    name: "integers within 2^53 into REAL",
    schema: tables("INTEGER", "REAL"),
    seed: row("1"),
    statement: "INSERT INTO t (w) SELECT CASE WHEN v = 1 THEN 1 ELSE 2 END FROM s;",
  },
  nulled("NULL into NOT NULL", "NOT NULL", { engine: notNull }),
  nulled("NULL into ON CONFLICT REPLACE", "NOT NULL ON CONFLICT REPLACE DEFAULT 'd'", {
    coercion: replaced,
    engine: ["'d'"],
  }),
  nulled("NULL into ON CONFLICT REPLACE without a default", "NOT NULL ON CONFLICT REPLACE", {
    engine: notNull,
  }),
  nulled("NULL into ON CONFLICT IGNORE", "NOT NULL ON CONFLICT IGNORE", {
    coercion: skipped,
    engine: [],
  }),
  nulled(
    "NULL under INSERT OR REPLACE",
    "NOT NULL DEFAULT 'd'",
    { coercion: replaced, engine: ["'d'"] },
    insertOr("REPLACE"),
  ),
  nulled(
    "NULL under INSERT OR IGNORE",
    "NOT NULL",
    { coercion: skipped, engine: [] },
    insertOr("IGNORE"),
  ),
  nulled(
    "NULL under INSERT OR ABORT over ON CONFLICT REPLACE",
    "NOT NULL ON CONFLICT REPLACE DEFAULT 'd'",
    { engine: notNull },
    insertOr("ABORT"),
  ),
  {
    engine: /datatype mismatch/,
    name: "an UPDATE of the rowid to NULL",
    schema: "CREATE TABLE s (v INTEGER); CREATE TABLE t (w INTEGER PRIMARY KEY);",
    seed: "INSERT INTO t VALUES (1);",
    statement: "UPDATE t SET w = nullif(w, 1);",
  },
];

/** The hook's answers and the refusals for `statement` over `schema`. */
export const answered = (schema: string, statement: string) => {
  const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
  const before = parse(schema);
  const all = parse(`${schema}\n${statement}`);
  const model = (ast: typeof all) => Effect.runSync(dialect.toDatabaseSchema(ast));
  const answers: FitGuardAnswer[] = [];
  const checks = checkDataFlows({
    after: model(all),
    answers: [],
    fitGuard: (request) => {
      const answer = dialect.fitGuard!(request);
      answers.push(answer);
      return answer;
    },
    flows: Effect.runSync(dialect.toDataFlow!(all)).slice(before.length),
    schema: model(before),
    typeChange: dialect.typeChange,
  });
  return { answers, ...checks };
};
