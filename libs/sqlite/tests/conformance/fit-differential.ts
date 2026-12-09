// Fit verdicts and fit guard answers against the engine (ADR 0048 Decision 9, ADR 0049 Decision 6),
// described in `libs/sqlite/DEVELOPMENT.md`.
// Registered by the `fit-differential.test.ts` of each driver that runs them on its engine.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { DataFlow, FitGuardAnswer, FitOutcome } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { checked, fitOf, flows } from "../fit-verdict.ts";
import type { Connection, Engine } from "./engine.ts";

/** `kept`, `equal` (the same number as integer or real), `changed`, or the failure's message. */
type Outcome = string;

/** `INSERT INTO n (<columns>) SELECT <select> FROM t`, judged on `n.w`. */
interface Case {
  /** What the fit guard hook answers; absent when core does not ask it. No hook answers `Guard`. */
  readonly answer?: Exclude<FitGuardAnswer["_tag"], "Guard">;
  readonly columns?: string;
  /** Why every row keeps its value although the verdict is `MayNotFit`. */
  readonly conservative?: string;
  /** What is written into `w`, over a row of `t`. */
  readonly expression: string;
  readonly name: string;
  /** Per seed. */
  readonly outcomes: readonly Outcome[];
  /** The condition core states for a NULL that only fails on a written row. */
  readonly reason?: string;
  /** One row of `t` each, as the SQL value of `v`. */
  readonly seeds: readonly string[];
  readonly select: string;
  /** The type of the source column `t.v`. */
  readonly source: string;
  /** `quote` of what the first seed stores. */
  readonly stored?: string;
  /** The columns of the target table `n`. */
  readonly target: string;
  readonly verdict: FitOutcome["_tag"] | "AlteredLiteral";
}

/** The SQL of a seed, and its outcome. */
type Row = readonly [seed: string, outcome: Outcome];

/** `INSERT INTO n (w) SELECT <expression> FROM t`, one outcome per seed. */
const written = (
  name: string,
  [source, target]: readonly [string, string],
  rows: readonly Row[],
  verdict: Case["verdict"],
  rest: Partial<Case> = {},
): Case => ({
  expression: "v",
  name,
  outcomes: rows.map(([, outcome]) => outcome),
  seeds: rows.map(([seed]) => seed),
  select: rest.expression ?? "v",
  source,
  target: `w ${target}`,
  verdict,
  ...rest,
});

const needed = { answer: "NoGuardNeeded" } as const;
const possible = { answer: "NoGuardPossible" } as const;
const notNull = "NOT NULL constraint failed: n.w";

/** One value of every storage class, with the numeric edges. */
const everyClass: readonly Row[] = [
  "NULL",
  "0",
  "9007199254740993",
  "9223372036854775807",
  "-9223372036854775808",
  "1.5",
  "-0.0",
  "1e300",
  "9e999",
  "''",
  "'abc'",
  "'0012'",
  "' 12 '",
  "'1e2'",
  "x'00'",
  "x'3132'",
].map((seed) => [seed, "kept"]);

// A copy between columns of one affinity is legitimate, whatever the source column holds.
const sameAffinity: readonly Case[] = ["INTEGER", "NUMERIC", "REAL", "TEXT", "BLOB", ""].map(
  (type) =>
    written(
      `every storage class of ${type || "an untyped column"} into the same`,
      [type, type],
      everyClass,
      "Fits",
    ),
);

// Legitimate fills (no refusal), each beside the value that makes the hook refuse where it does.
const fills: readonly Case[] = [
  ...sameAffinity,
  written("every storage class into BLOB", ["TEXT", "BLOB"], everyClass, "Fits"),
  written(
    "text under another collation",
    ["TEXT COLLATE NOCASE", "TEXT COLLATE RTRIM"],
    [
      ["'A'", "kept"],
      ["'a  '", "kept"],
    ],
    "Fits",
  ),
  written(
    "a NULL made by a collation's equality",
    ["TEXT COLLATE NOCASE NOT NULL", "TEXT NOT NULL"],
    [
      ["'b'", "kept"],
      ["'A'", notNull],
    ],
    "MayNotFit",
    { ...needed, expression: "nullif(v, 'a')" },
  ),
  written(
    "a nullable copy into NOT NULL",
    ["TEXT", "TEXT NOT NULL"],
    [
      ["' 12 '", "kept"],
      ["x'00'", "kept"],
      ["NULL", notNull],
    ],
    "MayNotFit",
    needed,
  ),
  written(
    "a nullable numeric copy into NOT NULL",
    ["INTEGER", "INTEGER NOT NULL"],
    [
      ["1", "kept"],
      ["'abc'", "kept"],
      ["NULL", notNull],
    ],
    "MayNotFit",
    needed,
  ),
  written(
    "a NULL replaced by coalesce",
    ["TEXT", "TEXT NOT NULL"],
    [
      ["'a'", "kept"],
      ["NULL", "kept"],
    ],
    "Fits",
    { expression: "coalesce(v, 'x')" },
  ),
  written(
    "integers into NUMERIC",
    ["INTEGER", "NUMERIC"],
    [
      ["9223372036854775807", "kept"],
      ["9007199254740993", "kept"],
      ["'abc'", "kept"],
    ],
    "Fits",
  ),
  written(
    "reals into INTEGER",
    ["REAL", "INTEGER"],
    [
      ["1.5", "kept"],
      ["1e300", "kept"],
      ["2.0", "equal"],
      ["-0.0", "equal"],
    ],
    "Fits",
  ),
  written(
    "integers up to and beyond 2^53 into REAL",
    ["INTEGER", "REAL"],
    [
      ["9007199254740992", "equal"],
      ["9007199254740993", "changed"],
      ["'abc'", "kept"],
    ],
    "MayNotFit",
    possible,
  ),
  written(
    "numbers into TEXT",
    ["INTEGER", "TEXT"],
    [
      ["'abc'", "kept"],
      ["12", "changed"],
    ],
    "MayNotFit",
    possible,
  ),
  written(
    "a number formatted by CAST",
    ["REAL", "TEXT"],
    [
      ["1e300", "kept"],
      ["-0.0", "kept"],
    ],
    "MayNotFit",
    { conservative: "core asks no hook about an explicit CAST", expression: "CAST(v AS TEXT)" },
  ),
  written("the literal 2^53 into REAL", ["INTEGER", "REAL"], [["1", "equal"]], "MayNotFit", {
    ...needed,
    conservative: "the lowering does not reproduce an integer beyond 2^53 - 1",
    expression: "9007199254740992",
  }),
  written("the literal 2^53 + 1 into REAL", ["INTEGER", "REAL"], [["1", "changed"]], "MayNotFit", {
    ...possible,
    expression: "9007199254740993",
  }),
  ...(
    [
      ["9007199254740991", "REAL", "equal"],
      ["-0.0", "INTEGER", "equal"],
      ["1e2", "INTEGER", "equal"],
      ["1e300", "NUMERIC", "kept"],
      ["9223372036854775807", "INTEGER", "kept"],
      ["-9223372036854775808", "NUMERIC", "kept"],
      ["'12abc'", "INTEGER", "kept"],
    ] as const
  ).map(([literal, target, outcome]) =>
    written(
      `the literal ${literal} into ${target}`,
      ["INTEGER", target],
      [["1", outcome]],
      "Fits",
      { expression: literal },
    ),
  ),
  written(
    "the clock's text into a numeric column",
    ["INTEGER", "DATETIME"],
    [["1", "kept"]],
    "Fits",
    { expression: "CURRENT_DATE" },
  ),
];

const cases: readonly Case[] = [
  ...fills,
  {
    columns: "x",
    expression: "'2020-01-01'",
    name: "a date default as text in a DATETIME column",
    outcomes: ["kept"],
    seeds: ["1"],
    select: "v",
    source: "INTEGER",
    target: "x INTEGER, w DATETIME DEFAULT '2020-01-01'",
    verdict: "Fits",
  },
  {
    columns: "x",
    expression: "1",
    name: "DEFAULT 1 on BOOLEAN",
    outcomes: ["kept"],
    seeds: ["1"],
    select: "v",
    source: "INTEGER",
    target: "x INTEGER, w BOOLEAN DEFAULT 1",
    verdict: "Fits",
  },
  {
    expression: "'0012'",
    name: "the literal '0012' into INTEGER",
    outcomes: ["changed"],
    seeds: ["1"],
    select: "'0012'",
    source: "INTEGER",
    stored: "12",
    target: "w INTEGER",
    verdict: "AlteredLiteral",
  },
  {
    expression: "v",
    name: "a same-affinity copy",
    outcomes: ["kept", "kept", "kept", "kept", "kept"],
    seeds: ["1", "1.5", "'abc'", "x'00'", "NULL"],
    select: "v",
    source: "INTEGER",
    target: "w INTEGER",
    verdict: "Fits",
  },
  {
    answer: "NoGuardPossible",
    expression: "v",
    name: "a TEXT into NUMERIC copy",
    outcomes: ["changed", "kept"],
    seeds: ["'0012'", "'abc'"],
    select: "v",
    source: "TEXT",
    stored: "12",
    target: "w NUMERIC",
    verdict: "MayNotFit",
  },
  {
    columns: "x",
    expression: "NULL",
    name: "a NOT NULL copy assigning NULL",
    outcomes: ["NOT NULL constraint failed: n.w"],
    reason: "succeeds only if main.t is empty",
    seeds: ["1"],
    select: "v",
    source: "INTEGER",
    target: "x INTEGER, w TEXT NOT NULL",
    verdict: "MayNotFit",
  },
];

const schemaOf = ({ source, target }: Case) =>
  `CREATE TABLE t (v ${source}); CREATE TABLE n (${target});`;
const statementOf = ({ columns = "w", select }: Case) =>
  `INSERT INTO n (${columns}) SELECT ${select} FROM t;`;

/** The hook's answer on `w`, where core asks for one. */
const answerOf = (item: Case) => {
  let answer: FitGuardAnswer["_tag"] | undefined;
  checked(schemaOf(item), statementOf(item), (request) => {
    const found = dialect.fitGuard!(request);
    if (request.column === "w") {
      answer = found._tag;
    }
    return found;
  });
  return answer;
};

/** The verdict on `w`, and the condition under which a NULL write still succeeds. */
const verdictOf = (item: Case) => {
  const flow = flows(`${schemaOf(item)} ${statementOf(item)}`).at(-1) as DataFlow;
  const { value } = flow.assignments.find(({ column }) => column === "w")!;
  const reason = checked(schemaOf(item), statementOf(item)).emptyOnly[0]?.text;
  const verdict =
    value._tag === "Literal" && value.altered
      ? "AlteredLiteral"
      : // ADR 0048 Decision 7, case 1: core makes this `NeverFits` conditional on the rows.
        reason === undefined
        ? fitOf(flow, "w")
        : "MayNotFit";
  return { reason, verdict };
};

export const fitDifferential = <C extends Connection>(engine: Engine<C>): void => {
  /** Runs the statement in a rolled-back transaction over `t` holding `seed`, or nothing. */
  const run = (item: Case, seed: string | undefined) => {
    const connection = engine.connector(":memory:", "write");
    try {
      connection.exec(schemaOf(item));
      if (seed !== undefined) {
        connection.exec(`INSERT INTO t VALUES (${seed})`);
      }
      const read = (value: string, table: string) =>
        connection
          .all(`SELECT quote(${value}) AS value, typeof(${value}) AS type FROM ${table}`)
          .map((row) => ({ ...row }));
      connection.exec("BEGIN");
      // An untyped column keeps each value as the expression gives it.
      connection.exec(`CREATE TABLE b (v); INSERT INTO b SELECT ${item.expression} FROM t`);
      const before = read("v", "b")[0];
      try {
        connection.exec(statementOf(item));
      } catch (cause) {
        return { outcome: cause instanceof Error ? cause.message : String(cause) };
      }
      const stored = read("w", "n");
      assert.equal(stored.length, seed === undefined ? 0 : 1);
      const after = stored[0];
      const kept = before?.["value"] === after?.["value"] && before?.["type"] === after?.["type"];
      const numbers = [before, after].every((row) =>
        /^(integer|real)$/.test(String(row?.["type"])),
      );
      // `+` drops the column affinity, so the numbers compare exactly.
      const equal =
        numbers && connection.all("SELECT +n.w = +b.v AS same FROM n, b")[0]?.["same"] == true;
      connection.exec("ROLLBACK");
      return { outcome: kept ? "kept" : equal ? "equal" : "changed", stored: after?.["value"] };
    } finally {
      connection.close();
    }
  };

  for (const item of cases) {
    test(`${engine.name} fit differential: ${item.name}`, { skip: engine.skip }, () => {
      assert.deepEqual(verdictOf(item), { reason: item.reason, verdict: item.verdict });
      const answer = answerOf(item);
      assert.equal(answer, item.answer);
      const results = item.seeds.map((seed) => run(item, seed));
      const outcomes = results.map(({ outcome }) => outcome);
      assert.deepEqual(outcomes, item.outcomes);
      if (item.stored !== undefined) {
        assert.equal(results[0]!.stored, item.stored);
      }
      const altered = outcomes.includes("changed");
      const same = outcomes.filter((outcome) => outcome === "kept" || outcome === "equal");
      if (answer === "NoGuardPossible") {
        assert.equal(altered, item.conservative === undefined);
      } else if (answer === "NoGuardNeeded" || item.verdict === "Fits") {
        assert.ok(!altered);
      }
      if (item.verdict === "MayNotFit" && item.conservative === undefined) {
        assert.ok(same.length < outcomes.length);
      } else if (item.verdict === "NeverFits" || item.verdict === "AlteredLiteral") {
        assert.equal(same.length, 0);
      }
      if (item.reason !== undefined) {
        // With no row to write, the statement succeeds.
        assert.equal(run(item, undefined).outcome, "kept");
      }
    });
  }
};
