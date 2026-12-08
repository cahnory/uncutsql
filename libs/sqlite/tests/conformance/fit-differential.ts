// Fit verdicts against the engine (ADR 0048 Decision 9), described in `libs/sqlite/DEVELOPMENT.md`.
// Registered by the `fit-differential.test.ts` of each driver that runs them on its engine.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { DataFlow, FitOutcome } from "@uncutsql/core";

import { checked, fitOf, flows } from "../fit-verdict.ts";
import type { Connection, Engine } from "./engine.ts";

/** `kept`, `changed`, or the message of the failed statement. */
type Outcome = string;

/** `INSERT INTO n (<columns>) SELECT <select> FROM t`, judged on `n.w`. */
interface Case {
  readonly columns?: string;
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

const cases: readonly Case[] = [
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
      const written = read(item.expression, "t");
      try {
        connection.exec(statementOf(item));
      } catch (cause) {
        return { outcome: cause instanceof Error ? cause.message : String(cause) };
      }
      const stored = read("w", "n");
      assert.equal(stored.length, written.length);
      connection.exec("ROLLBACK");
      const [before, after] = [written[0], stored[0]];
      const kept = before?.["value"] === after?.["value"] && before?.["type"] === after?.["type"];
      return { outcome: kept ? "kept" : "changed", stored: after?.["value"] };
    } finally {
      connection.close();
    }
  };

  for (const item of cases) {
    test(`${engine.name} fit differential: ${item.name}`, { skip: engine.skip }, () => {
      assert.deepEqual(verdictOf(item), { reason: item.reason, verdict: item.verdict });
      const results = item.seeds.map((seed) => run(item, seed));
      const outcomes = results.map(({ outcome }) => outcome);
      assert.deepEqual(outcomes, item.outcomes);
      if (item.stored !== undefined) {
        assert.equal(results[0]!.stored, item.stored);
      }
      if (item.verdict === "Fits") {
        assert.ok(!outcomes.includes("changed"));
      } else if (item.verdict === "MayNotFit") {
        assert.ok(outcomes.some((outcome) => outcome !== "kept"));
      } else {
        assert.ok(!outcomes.includes("kept"));
      }
      if (item.reason !== undefined) {
        // With no row to write, the statement succeeds.
        assert.equal(run(item, undefined).outcome, "kept");
      }
    });
  }
};
