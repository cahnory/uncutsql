// The fit guard hook of ADR 0049 Decision 2, over the real lowering and core's checks.
import assert from "node:assert/strict";
import { test } from "node:test";

import { dialect } from "../src/index.ts";
import { answered, fitGuardCases } from "./fit-guard-cases.ts";

for (const { coercion, name, schema, statement, unasked } of fitGuardCases) {
  test(`fit guard hook: ${name}`, () => {
    const { answers, fitGuards, refusals } = answered(schema, statement);
    if (unasked) {
      assert.deepEqual([answers, fitGuards], [[], []]);
      return;
    }
    assert.deepEqual(
      answers.map(({ _tag }) => _tag),
      [coercion ? "NoGuardPossible" : "NoGuardNeeded"],
    );
    assert.deepEqual(fitGuards, []);
    if (coercion) {
      assert.deepEqual(
        refusals.map(({ code }) => code),
        ["NoFitGuard"],
      );
      assert.match(refusals[0]!.message, coercion);
    } else {
      assert.deepEqual(refusals, []);
    }
  });
}

const source = "CREATE TABLE s (v BLOB);";

test("BLOB, untyped and ANY columns keep every value", () => {
  for (const target of ["w BLOB)", "w)", "w ANY) STRICT"]) {
    const result = answered(
      `${source} CREATE TABLE t (${target};`,
      "INSERT INTO t (w) SELECT likely(v) FROM s;",
    );
    assert.deepEqual([result.answers, result.refusals], [[], []], target);
  }
});

test("CURRENT_DATE, CURRENT_TIME and CURRENT_TIMESTAMP are text no numeric affinity reads", () => {
  for (const keyword of ["CURRENT_DATE", "CURRENT_TIME", "CURRENT_TIMESTAMP"]) {
    for (const target of ["TEXT", "DATETIME", "INTEGER", "REAL"]) {
      const written = answered(
        `${source} CREATE TABLE t (w ${target} NOT NULL);`,
        `INSERT INTO t (w) VALUES (${keyword});`,
      );
      assert.deepEqual([written.answers, written.refusals], [[], []], `${keyword} ${target}`);
    }
    // A STRICT INTEGER column refuses it loudly.
    const refused = answered(
      `${source} CREATE TABLE t (w INTEGER) STRICT;`,
      `INSERT INTO t (w) VALUES (coalesce(${keyword}, 1));`,
    );
    assert.deepEqual(refused.refusals, [], keyword);
  }
  const defaulted = answered(
    "CREATE TABLE t (a INTEGER, w TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);",
    "INSERT OR IGNORE INTO t (a) VALUES (1);",
  );
  assert.deepEqual([defaulted.answers, defaulted.refusals], [[], []]);
});

test("a rowid SQLite picks is not asked about", () => {
  for (const statement of [
    "INSERT INTO t (a) VALUES (1);",
    "INSERT INTO t (id, a) VALUES (NULL, 1);",
  ]) {
    const result = answered("CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER);", statement);
    assert.deepEqual([result.answers, result.refusals], [[], []], statement);
  }
});

test("a request without the table's declaration is refused", () => {
  const answer = dialect.fitGuard!({
    column: "w",
    reason: "it may be any value",
    rows: { shape: { _tag: "Total" }, sources: [] },
    select: "all",
    source: { null: "never", values: "anything" },
    table: { catalog: "main", name: "t" },
    target: { nullable: true, values: [{ kind: "integer" }] },
    write: "update",
  });
  assert.equal(answer._tag, "NoGuardPossible");
});
