import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { Effect } from "effect";

import {
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  StatementEditError,
} from "@uncutsql/core";
import type { CarriedSource, DatabaseMigration, MigrationDecision } from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const model = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast)));

const planned = (before: string, after: string): DatabaseMigration =>
  Effect.runSync(
    Effect.gen(function* () {
      const review = yield* prepareMigrationDecisions(
        model(before),
        model(after),
        dialect.typeChange,
      );
      const decisions = review.decisions.map(
        (decision) => ({ ...decision, resolution: { action: "drop" } }) as MigrationDecision,
      );
      const { diff } = yield* resolveMigrationDecisions(
        model(before),
        model(after),
        { ...review, decisions },
        dialect.typeChange,
      );
      return planDatabaseMigration(diff);
    }),
  );

const encoded = (migration: DatabaseMigration, before: string, after: string) =>
  Effect.runSync(
    Effect.flatMap(
      dialect.lowerMigration(migration, model(before), model(after)),
      dialect.encodeMigration,
    ),
  );

const carry = (up: string, carried: readonly CarriedSource[]) =>
  Effect.runSync(dialect.carryStatements!(up, carried));
const refusal = (up: string, carried: readonly CarriedSource[]) =>
  Effect.runSync(Effect.flip(dialect.carryStatements!(up, carried)));

/** The expand, fill and contract parts of a phased script. */
const phases = (script: string) => {
  const match = /-- Expand\n([^]*)-- Fill: write the data step here\.\n([^]*?)-- Contract\n([^]*)/;
  const found = match.exec(script);
  assert.ok(found, script);
  return { contract: found[3]!, expand: found[1]!, fill: found[2]! };
};

// An added column, a dropped column and a rebuild (the new NOT NULL on `b`).
const before = "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT)";
const after = "CREATE TABLE t (id INTEGER PRIMARY KEY, b TEXT NOT NULL, c TEXT)";

describe("a carry plan", () => {
  const up = { ...planned(before, after), carry: true as const };
  const script = encoded(up, before, after);

  it("splits expand and contract without subject lines", () => {
    const { contract, expand, fill } = phases(script);
    assert.match(script, /^BEGIN IMMEDIATE;$/m);
    assert.match(expand, /ADD COLUMN "c" TEXT;/);
    assert.doesNotMatch(expand, /__uncutsql_rebuild/);
    assert.equal(fill, "");
    assert.match(contract, /__uncutsql_rebuild/);
  });

  it("gives down the same layout", () => {
    const mirrored = planDownMigration({
      ...up,
      migrations: [{ column: "a", table: { catalog: "main", name: "t" } }],
    });
    assert.ok(typeof mirrored !== "string", String(mirrored));
    assert.equal(mirrored.carry, true);
    const { contract, expand } = phases(encoded(mirrored, after, before));
    assert.match(expand, /ADD COLUMN "a" TEXT;/);
    assert.match(contract, /__uncutsql_rebuild/);

    // Without anything re-created, only `carry` asks for the layout, and no line names a subject.
    const additive = "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT, c TEXT)";
    const down = planDownMigration({ ...planned(before, additive), carry: true });
    assert.ok(typeof down !== "string", String(down));
    const split = phases(encoded(down, additive, before));
    // Expand holds only the preflight: the removal of `c` waits for the fill.
    assert.doesNotMatch(split.expand, /ALTER TABLE|__uncutsql_rebuild/);
    assert.equal(split.fill, "");
    assert.match(split.contract, /__uncutsql_rebuild/);
  });

  it("has a fill point without any change", () => {
    assert.equal(phases(encoded({ carry: true, procedures: [] }, before, before)).fill, "");
  });

  it("leaves a plan without carry unchanged", () => {
    const plain = encoded(planned(before, after), before, after);
    assert.doesNotMatch(plain, /-- (Expand|Fill|Contract)|BEGIN IMMEDIATE/);
    assert.equal("carry" in planned(before, after), false);
  });

  it("replays and applies with the carried statements", () => {
    const first = "UPDATE t\n  SET c = a -- keep the old value\n  WHERE a IS NOT NULL;";
    const second = "UPDATE t SET b = /* required */ 'none' WHERE b IS NULL;";
    const result = carry(script, [
      { source: `-- header\nBEGIN;\n${first}\nCOMMIT;`, statements: [1] },
      // The last statement of a source has no terminator.
      { source: second.slice(0, -1), statements: [0] },
    ]);
    assert.ok(result.includes(`\n${first}\n${second.slice(0, -1)}\n;\n-- Contract`), result);
    assert.doesNotMatch(result, /-- Fill|-- header/);
    const replayed = (migration: string) => model(`${before};\n${migration}`);
    assert.deepEqual(replayed(result), replayed(script));

    const database = new DatabaseSync(":memory:");
    database.exec(`${before}; INSERT INTO t VALUES (1, 'x', NULL);`);
    database.exec(result);
    assert.deepEqual(
      database
        .prepare("SELECT * FROM t")
        .all()
        .map((row) => ({ ...row })),
      [{ b: "none", c: "x", id: 1 }],
    );
  });

  it("keeps the subject lines of the fill", () => {
    const result = carry(
      "-- Fill: write the data step here.\n-- main.t.a still holds the old values.",
      [{ source: "DELETE FROM t; DELETE FROM u;", statements: [1, 0] }],
    );
    assert.equal(result, "DELETE FROM u;\nDELETE FROM t;\n-- main.t.a still holds the old values.");
  });

  it("fails without a fill point or on a missing statement", () => {
    const source = "DELETE FROM t;";
    assert.match(
      refusal("BEGIN;\nCOMMIT;", [{ source, statements: [0] }]).message,
      /no line "-- Fill: write the data step here\."/,
    );
    for (const index of [-1, 1, 0.5]) {
      const error = refusal(script, [{ source, statements: [index] }]);
      assert.ok(error instanceof StatementEditError);
      assert.equal(error.reason, "OutOfRange");
    }
  });
});
