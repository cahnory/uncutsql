import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  costPreview,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { CostItem, MigrationDecision, StatementFlow } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const parse = (sql: string) => Effect.runSync(dialect.parse(sql));
const model = (sql: string) => Effect.runSync(dialect.toDatabaseSchema(parse(sql)));

/** The flows of `file`, replayed after `before` as another document. */
const flows = (before: string, file: string) =>
  Effect.runSync(dialect.toDataFlow!(dialect.combineSchemas!([parse(before), parse(file)]))).filter(
    (flow) => flow.document === 1,
  );

const costs = (own: readonly StatementFlow[]) => own.flatMap((flow) => flow.costs ?? []);
const id = (name: string) => ({ catalog: "main", name });
const lock: CostItem = { _tag: "Lock", blocks: "writes", mode: "write" };

const answers = {
  column: { action: "drop" },
  type_change_failure: { action: "accept_failure" },
  type_change_loss: { action: "guard" },
} as const;

/** The flows of what `generate` writes from `before` to `after`. */
const generated = (before: string, after: string) => {
  const pending = Effect.runSync(
    prepareMigrationDecisions(model(before), model(after), dialect.typeChange),
  );
  const decisions = pending.decisions.map((decision) => ({
    ...decision,
    resolution: answers["kind" in decision ? decision.kind! : "column"],
  })) as MigrationDecision[];
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(
      pending.before,
      pending.after,
      { ...pending, decisions },
      dialect.typeChange,
    ),
  );
  const sql = Effect.runSync(
    Effect.flatMap(
      dialect.lowerMigration(planDatabaseMigration(diff), pending.before, pending.after),
      dialect.encodeMigration,
    ),
  );
  return flows(before, sql);
};

test("a rebuild states its rewrite, index builds, guard scans and foreign-key scan", () => {
  const tables = (type: string) =>
    `CREATE TABLE p (id INTEGER PRIMARY KEY);
CREATE TABLE t (a ${type}, b TEXT, p INTEGER REFERENCES p (id));
CREATE INDEX i ON t (a); CREATE UNIQUE INDEX u ON t (p)`;
  const before = tables("TEXT").replace("b TEXT,", "b TEXT, gone TEXT,");
  const own = generated(before, tables("INTEGER"));
  const found = costs(own);
  assert.deepEqual(
    found.filter((item) => item._tag === "Lock"),
    [lock],
  );
  assert.deepEqual(
    found.filter((item) => item._tag === "Rewrite"),
    [{ _tag: "Rewrite", table: id("t") }],
  );
  assert.deepEqual(
    found.filter((item) => item._tag === "IndexBuild"),
    ["i", "u"].map((index) => ({ _tag: "IndexBuild", index, table: id("t") })),
  );
  const scans = found.flatMap((item) =>
    item._tag === "Scan" ? [`${item.reason} ${item.table.name}`] : [],
  );
  // The drop guard and the type change guards, then the check of the schema's foreign keys.
  assert.ok(scans.filter((item) => item === "guard t").length >= 2, scans.join());
  assert.ok(scans.includes("foreign key t"), scans.join());
  assert.ok(!scans.includes("foreign key p"), scans.join());
  assert.ok(scans.includes("unique t"), scans.join());
  assert.deepEqual(
    scans.filter((item) => item.startsWith("check") || item.startsWith("not null")),
    [],
  );
  // The preview words the rewrite instead of the rows of the copy.
  assert.ok(
    !costPreview(own).some((line) => line.text.startsWith("may insert rows into main.__uncutsql")),
  );
});

test("an authored INSERT SELECT rewrites nothing", () => {
  const own = flows(
    "CREATE TABLE t (a); CREATE TABLE __uncutsql_other (a)",
    "INSERT INTO __uncutsql_other (a) SELECT a FROM t",
  );
  assert.deepEqual(costs(own), [lock]);
});

test("a fill states the triggers it fires, followed through their writes", () => {
  const own = flows(
    `CREATE TABLE p (a, b); CREATE TABLE audit (a); CREATE TABLE seen (a);
CREATE TRIGGER second AFTER UPDATE OF a ON p BEGIN INSERT INTO audit (a) VALUES (1); END;
CREATE TRIGGER first AFTER UPDATE ON p BEGIN SELECT 1; END;
CREATE TRIGGER other AFTER UPDATE OF b ON p BEGIN SELECT 1; END;
CREATE TRIGGER logged AFTER INSERT ON audit BEGIN INSERT INTO seen (a) VALUES (1); END`,
    `UPDATE p SET a = b;
CREATE TRIGGER late AFTER DELETE ON p BEGIN SELECT 1; END`,
  );
  assert.deepEqual(own[0]!.costs, [
    lock,
    { _tag: "TriggersFire", table: id("audit"), triggers: ["logged"] },
    { _tag: "TriggersFire", table: id("p"), triggers: ["first", "second"] },
  ]);
  assert.equal(own[1]!.costs, undefined);
});

test("the lock is on the first statement that writes", () => {
  const own = flows(
    "CREATE TABLE t (a); CREATE INDEX i ON t (a)",
    `PRAGMA foreign_keys = OFF; SELECT a FROM t; CREATE TABLE IF NOT EXISTS t (a);
CREATE INDEX IF NOT EXISTS i ON t (a); DROP VIEW IF EXISTS v; DELETE FROM t; DROP TABLE t`,
  );
  assert.deepEqual(
    own.map((flow) => flow.costs),
    [undefined, undefined, undefined, undefined, undefined, [lock], undefined],
  );
});

test("an added column scans only for what SQLite tests on existing rows", () => {
  const own = flows(
    "CREATE TABLE t (a)",
    `ALTER TABLE t ADD COLUMN b NOT NULL DEFAULT 1;
ALTER TABLE t ADD COLUMN c CHECK (c > 0);
CREATE TABLE n (a UNIQUE NOT NULL CHECK (a > 0))`,
  );
  assert.deepEqual(
    own.map((flow) => flow.costs),
    [[lock], [{ _tag: "Scan", reason: "check", table: id("t") }], undefined],
  );
});
