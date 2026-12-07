import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  validateTypeChangeFallback,
} from "@uncutsql/core";
import type { TypeChange, TypeChangeLiteral } from "@uncutsql/core";

import { dialect, MigrationPlanError } from "../src/index.ts";

const model = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));
const review = (before: string, after: string) =>
  Effect.runSync(prepareMigrationDecisions(model(before), model(after), dialect.typeChange));
const table = (declaration: string, options = "") =>
  `CREATE TABLE t (id INTEGER PRIMARY KEY, v ${declaration}) ${options}`;

const loss = ["type_change_loss"];
const both = ["type_change_failure", "type_change_loss"];
const none: string[] = [];
const destinations = [
  ["BIGINT", ""],
  ["DOUBLE PRECISION", ""],
  ["DECIMAL(9,2)", ""],
  ["VARCHAR(32)", ""],
  ["", ""],
  ["ANY", "STRICT"],
] as const;
const questions = (before: string, after: string) =>
  review(before, after)
    .decisions.map((item) => ("kind" in item ? item.kind : undefined))
    .sort();

test("type-change questions follow the storage-domain and destination-affinity matrix", () => {
  const rows = [
    { counts: [none, loss, none, none, none, none], source: "INT", strict: true },
    { counts: [loss, none, none, loss, loss, none], source: "REAL", strict: true },
    { counts: [both, both, both, none, none, both], source: "TEXT", strict: true },
    { counts: [both, both, both, none, none, both], source: "BLOB", strict: true },
    { counts: [both, both, both, none, loss, both], source: '"ANY"', strict: true },
    ...["INTEGER", "REAL", "TEXT", "BLOB", "NUMERIC"].map((source) => ({
      counts: [both, both, both, none, loss, both],
      source,
      strict: false,
    })),
    // The same declaration under STRICT stores values as given: no conversion.
    { counts: [both, both, both, none, loss, none], source: "any", strict: false },
  ];
  for (const { counts, source, strict } of rows) {
    for (const [index, [target, mode]] of destinations.entries()) {
      assert.deepEqual(
        questions(table(source, strict ? "STRICT" : ""), table(target, mode)),
        counts[index],
        `${source} (${strict ? "STRICT" : "ordinary"}) → ${target || "no type"} (${mode || "ordinary"})`,
      );
    }
  }
});

test("classification distinguishes STRICT ANY, generated columns and WITHOUT ROWID", () => {
  assert.deepEqual(questions(table("REAL", "STRICT"), table("ANY")), none);
  assert.deepEqual(questions(table("INT", "STRICT"), table("INTEGER", "STRICT")), none);
  assert.deepEqual(questions(table("INT"), table("INT NOT NULL")), none);
  assert.deepEqual(questions(table("INT"), table("INT NOT NULL", "STRICT")), none);
  assert.deepEqual(questions(table("INT"), table("INTEGER")), both);
  assert.deepEqual(questions(table(""), table("FlOaT")), both);
  const noType = review(table(""), table("FlOaT")).decisions;
  assert.ok(noType.every(({ question }) => /main\.t\.v from no type to FlOaT/.test(question)));
  const toNoType = review(table("REAL"), table("")).decisions;
  assert.ok(toNoType.every(({ question }) => /from REAL to no type/.test(question)));
  for (const storage of ["VIRTUAL", "STORED"]) {
    const before = table(`INTEGER AS (id) ${storage}`, "STRICT");
    assert.deepEqual(questions(before, table("REAL", "STRICT")), both);
    assert.deepEqual(questions(before, table(`REAL AS (id) ${storage}`, "STRICT")), none);
  }
  assert.deepEqual(questions(table("BLOB"), table("TEXT AS (id)")), none);
  assert.deepEqual(
    questions(table("INT", "WITHOUT ROWID, STRICT"), table("REAL", "WITHOUT ROWID, STRICT")),
    loss,
  );
  assert.deepEqual(questions(table("INT", "WITHOUT ROWID"), table("REAL", "WITHOUT ROWID")), both);
});

const answered = (before: string, after: string) => {
  const pending = review(before, after);
  const decisions = pending.decisions.map((decision) => ({
    ...decision,
    resolution: {
      action:
        "kind" in decision && decision.kind === "type_change_loss" ? "guard" : "accept_failure",
    },
  }));
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(
      pending.before,
      pending.after,
      { ...pending, decisions },
      dialect.typeChange,
    ),
  );
  return Effect.runSync(
    Effect.flatMap(
      dialect.lowerMigration(planDatabaseMigration(diff), pending.before, pending.after),
      dialect.encodeMigration,
    ),
  );
};

test("declarations that differ only in letter case do not convert", () => {
  for (const [source, target, options] of [
    ["text", "TEXT", ""],
    ["int", "INT", ""],
    ["Real", "REAL", "STRICT"],
    ["any", "ANY", "STRICT"],
  ] as const) {
    assert.deepEqual(questions(table(source, options), table(target, options)), none);
    assert.doesNotMatch(
      answered(table(source, options), table(target, options)),
      /CAST|__uncutsql_type_change_guard/,
    );
  }
});

test("dropping STRICT converts an ANY column to NUMERIC affinity", () => {
  const before = table("ANY", "STRICT");
  assert.deepEqual(questions(before, table("ANY")), both);
  assert.ok(
    review(before, table("ANY")).decisions.every(({ question }) =>
      /from ANY in a STRICT table to ANY in an ordinary table/.test(question),
    ),
  );
  const sql = answered(before, table("ANY"));
  assert.match(sql, /type_change_failure: main\.t\.v/);
  assert.match(sql, /type_change_loss: main\.t\.v/);
  assert.match(sql, /CAST\("v" AS NUMERIC\)/);
  // Copying into STRICT ANY stores values as given, so adding STRICT converts nothing.
  assert.deepEqual(questions(table("ANY"), before), none);
  assert.doesNotMatch(answered(table("ANY"), before), /CAST|__uncutsql_type_change_guard/);
  // A typed column keeps its affinity either way.
  assert.deepEqual(questions(table("INT", "STRICT"), table("INT")), none);
});

test("lowering refuses a type change with missing decisions", () => {
  for (const [source, target, options] of [
    ["TEXT", "INTEGER", ""],
    ["INT", "REAL", "STRICT"],
  ] as const) {
    const before = model(table(source, options));
    const after = model(table(target, options));
    const { diff } = Effect.runSync(resolveMigrationDecisions(before, after));
    const result = Effect.runSync(
      Effect.result(dialect.lowerMigration(planDatabaseMigration(diff), before, after)),
    );
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof MigrationPlanError);
    assert.deepEqual(result.failure.diagnostics, [
      {
        code: "UnresolvedTypeChange",
        column: "v",
        message: `Cannot change column "v" from ${source} to ${target} without a type-change decision; resolve migration decisions with dialect.typeChange (ADR 0042).`,
        table: { name: "t", schema: "main" },
      },
    ]);
  }
});

test("lowering requires both answers for a possibly lossy and failing type change", () => {
  const pending = review(table("TEXT"), table("INTEGER"));
  const { after, before } = pending;
  const decisions = pending.decisions.map((decision) => ({
    ...decision,
    resolution: {
      action:
        "kind" in decision && decision.kind === "type_change_loss"
          ? "accept_loss"
          : "accept_failure",
    },
  }));
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(before, after, { ...pending, decisions }, dialect.typeChange),
  );
  const migration = planDatabaseMigration(diff);
  const [answer] = migration.typeChanges ?? [];
  assert.ok(answer?.failure && answer.loss);
  const { failure, loss, ...column } = answer;
  for (const incomplete of [
    { ...column, failure },
    { ...column, loss },
  ]) {
    const result = Effect.runSync(
      Effect.result(
        dialect.lowerMigration({ ...migration, typeChanges: [incomplete] }, before, after),
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof MigrationPlanError);
    assert.deepEqual(
      result.failure.diagnostics.map(({ code, column }) => ({ code, column })),
      [{ code: "UnresolvedTypeChange", column: "v" }],
    );
  }
});

test("lowering refuses BLOB-domain conversions to TEXT without asking questions", () => {
  const sources = [
    table("BLOB", "STRICT"),
    table("ANY", "STRICT"),
    table("INTEGER AS (id) VIRTUAL", "STRICT"),
    table("INT"),
    table(""),
  ];
  for (const source of sources) {
    const decisions = review(source, table("VaRcHaR(32)"));
    assert.deepEqual(decisions.decisions, []);
    const { diff } = Effect.runSync(
      resolveMigrationDecisions(decisions.before, decisions.after, decisions, dialect.typeChange),
    );
    const result = Effect.runSync(
      Effect.result(
        dialect.lowerMigration(planDatabaseMigration(diff), decisions.before, decisions.after),
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof MigrationPlanError);
    assert.equal(result.failure.diagnostics.length, 1);
    const [diagnostic] = result.failure.diagnostics;
    assert.equal(diagnostic!.code, "UnsupportedTypeChange");
    assert.equal(diagnostic!.column, "v");
    assert.deepEqual(diagnostic!.table, { name: "t", schema: "main" });
    assert.match(result.failure.message, /\["main","t"\]: .*"v" from .* to VaRcHaR\(32\)/);
    assert.match(
      result.failure.message,
      /No reliable convertibility predicate for BLOB values converted to TEXT \(ADR 0042\)/,
    );
  }
});

const fallback = (destination: string, options: string, literal: TypeChangeLiteral) => {
  const decisions = review(table("BLOB"), table(destination, options));
  const failure = decisions.decisions.find(
    (item) => "kind" in item && item.kind === "type_change_failure",
  );
  assert.ok(failure && "kind" in failure && failure.kind === "type_change_failure");
  return validateTypeChangeFallback(decisions, failure, literal, dialect.typeChange);
};

test("fallbacks fit the destination storage class and STRICT declaration", () => {
  for (const value of [null, 0, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
    assert.equal(fallback("INTEGER", "STRICT", value), undefined);
  }
  for (const value of [1.5, Number.MAX_SAFE_INTEGER + 1, "12", true, [], {}]) {
    assert.match(fallback("INTEGER", "STRICT", value)!, /does not fit/);
  }
  assert.match(fallback("INTEGER NOT NULL", "", null)!, /nullable/);
  for (const target of ["DOUBLE", "DECIMAL(9,2)", "ANY"]) {
    assert.equal(fallback(target, "", 1.5), undefined);
    assert.match(fallback(target, "", "1.5")!, /does not fit/);
    assert.match(fallback(target, "", Infinity)!, /does not fit/);
  }
  assert.equal(fallback("REAL", "STRICT", 1.5), undefined);
  assert.equal(fallback("ANY", "STRICT", "001"), undefined);
  assert.equal(fallback("ANY", "STRICT", 1.5), undefined);
  assert.match(fallback("ANY", "STRICT", true)!, /does not fit/);
  assert.match(fallback("NUMERIC", "STRICT", 1)!, /invalid in a STRICT table/);
});

test("fallback CHECK validation uses affinity and SQL three-valued logic", () => {
  const range = "INTEGER CHECK (v BETWEEN -2 AND '3' AND NOT (v IN (0, 1)))";
  assert.equal(fallback(range, "", -2), undefined);
  assert.equal(fallback(range, "", 3), undefined);
  assert.equal(fallback(range, "", null), undefined);
  assert.match(fallback(range, "", 4)!, /violates a CHECK/);
  assert.match(fallback(range, "", 1)!, /violates a CHECK/);
  assert.equal(fallback("INTEGER CHECK (v IN (1, NULL))", "", 0), undefined);
  assert.match(fallback("INTEGER CHECK (v IS NOT NULL)", "", null)!, /violates a CHECK/);
  assert.match(fallback("INTEGER CHECK (v IS NULL OR v = 2)", "", 3)!, /violates a CHECK/);
  assert.match(fallback("INTEGER, CHECK (v NOT BETWEEN 1 AND 3)", "", 2)!, /violates a CHECK/);
  assert.equal(fallback("INTEGER CHECK (v > id)", "", 1), undefined);
  assert.equal(fallback("INTEGER CHECK (abs(v) > 5)", "", 1), undefined);
  assert.equal(fallback("ANY COLLATE NOCASE CHECK (v IN ('a', 'b'))", "STRICT", "A"), undefined);
  assert.match(fallback("ANY CHECK (v = '1')", "STRICT", 1)!, /violates a CHECK/);
  assert.equal(fallback("ANY COLLATE custom CHECK (v < 'a')", "STRICT", "z"), undefined);
});

test("fallbacks cannot write generated columns or replace primary key values with NULL", () => {
  for (const sql of [
    "CREATE TABLE t (v INTEGER PRIMARY KEY)",
    "CREATE TABLE t (v INT, PRIMARY KEY (v)) STRICT",
    "CREATE TABLE t (v INT, PRIMARY KEY (v)) WITHOUT ROWID",
    "CREATE TABLE t (id INTEGER, v INTEGER AS (id))",
  ]) {
    const before = model("CREATE TABLE t (v TEXT)");
    const after = model(sql);
    const side = (schema: typeof before): TypeChange["before"] => {
      const [table] = schema.tables;
      return { column: table!.columns.find(({ key }) => key === "v")!, schema, table: table! };
    };
    assert.match(
      dialect.typeChange.validateFallback({ after: side(after), before: side(before) }, null)!,
      /nullable|generated/,
    );
  }
});

test("a migrated type change lowers to neither a conversion nor a guard", () => {
  const pending = review(table("TEXT"), table("INTEGER"));
  const { after, before } = pending;
  const decisions = pending.decisions.map((decision) => ({
    ...decision,
    resolution: { action: "migrate" },
  }));
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(before, after, { ...pending, decisions }, dialect.typeChange),
  );
  const sql = Effect.runSync(
    Effect.flatMap(
      dialect.lowerMigration(planDatabaseMigration(diff), before, after),
      dialect.encodeMigration,
    ),
  );
  assert.match(sql, /RENAME COLUMN "v" TO "__uncutsql_old_v"/);
  assert.doesNotMatch(sql, /CAST|__uncutsql_type_change_guard|type_change_/);
});
