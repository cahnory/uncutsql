import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { Effect } from "effect";

import {
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
  sameStructuralKey,
  StatementEditError,
  structuralKey,
} from "@uncutsql/core";
import type {
  CarriedSource,
  DatabaseMigration,
  InPlaceCarry,
  MigrationDecision,
} from "@uncutsql/core";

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

const carry = (up: string, carried: readonly CarriedSource[], inPlace?: readonly InPlaceCarry[]) =>
  Effect.runSync(dialect.carryStatements!(up, carried, inPlace));
const refusal = (
  up: string,
  carried: readonly CarriedSource[],
  inPlace?: readonly InPlaceCarry[],
) => Effect.runSync(Effect.flip(dialect.carryStatements!(up, carried, inPlace)));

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

  const flowsOf = (migration: string) =>
    Effect.runSync(
      Effect.flatMap(dialect.parse(`${before};\n${migration}`), (ast) => dialect.toDataFlow!(ast)),
    );
  /** The rebuild copy of a script: its index among the statements, and its text. */
  const copyOf = (migration: string) => {
    const flows = flowsOf(migration);
    const found = flows.flatMap(({ statement }) => {
      const key = structuralKey(flows, statement);
      return key ? [{ key, statement }] : [];
    });
    assert.equal(found.length, 1, migration);
    assert.ok(sameStructuralKey(found[0]!.key, { kind: "rebuild", table: found[0]!.key.table }));
    assert.deepEqual(found[0]!.key, { kind: "rebuild", table: { catalog: "main", name: "t" } });
    const text = /INSERT [^;]*__uncutsql_rebuild[^;]*;/.exec(migration);
    assert.ok(text, migration);
    // The statements of `before` precede those of the migration.
    return { statement: found[0]!.statement - 1, text: text[0] };
  };

  it("replaces the rebuild copy in place, beside the fill", () => {
    const copy = copyOf(script);
    const edited = copy.text.replace(/;$/, " WHERE /* kept */ b IS NOT NULL;");
    const fill = "UPDATE t SET c = a;";
    const result = carry(
      script,
      [{ source: fill, statements: [0] }],
      [{ replaces: copy.statement, source: edited, statement: 0 }],
    );
    assert.equal(
      result,
      script.replace("-- Fill: write the data step here.", fill).replace(copy.text, edited),
    );
    const database = new DatabaseSync(":memory:");
    database.exec(`${before}; INSERT INTO t VALUES (1, 'x', NULL), (2, 'y', 'z');`);
    database.exec(result);
    assert.deepEqual(
      database
        .prepare("SELECT id FROM t")
        .all()
        .map((row) => row["id"]),
      [2],
    );
  });

  it("rewrites the name of another temporary table", () => {
    const copy = copyOf(script);
    const name = /__uncutsql_rebuild\w*/.exec(copy.text)![0];
    const edited = copy.text.replace(/;$/, " WHERE b IS NOT NULL;");
    const result = carry(
      script,
      [],
      [
        {
          replaces: copy.statement,
          source: edited.replace(name, "__uncutsql_rebuild_99"),
          statement: 0,
        },
      ],
    );
    assert.doesNotMatch(result, /__uncutsql_rebuild_99/);
    assert.ok(result.includes(name));
    assert.match(result, /WHERE\s+"?b"? IS NOT NULL;/i);
    assert.deepEqual(copyOf(result).statement, copy.statement);
  });

  it("refuses a missing or twice replaced statement", () => {
    const source = "DELETE FROM t;";
    const reason = (...inPlace: InPlaceCarry[]) => {
      const error = refusal(script, [], inPlace);
      assert.ok(error instanceof StatementEditError, String(error));
      return error.reason;
    };
    assert.equal(reason({ replaces: 999, source, statement: 0 }), "OutOfRange");
    assert.equal(reason({ replaces: 0, source, statement: 1 }), "OutOfRange");
    const twice = { replaces: 0, source, statement: 0 };
    assert.equal(reason(twice, twice), "DuplicateEdit");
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
