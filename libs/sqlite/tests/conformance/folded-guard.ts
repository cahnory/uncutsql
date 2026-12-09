// Probes behind ADR 0049 Decision 5 (DMG-16-1): the forms that could abort a rebuild copy on a
// value that does not fit. Facts only; results are tabled in `libs/sqlite/DEVELOPMENT.md`.
// Registered by the `folded-guard.test.ts` of each driver that runs them on its engine.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect } from "../../src/index.ts";

/** What the probes use of a driver's connection. */
interface Connection {
  readonly all: (sql: string) => readonly Readonly<Record<string, unknown>>[];
  readonly close: () => void;
  readonly exec: (sql: string) => void;
  readonly inTransaction: () => boolean;
}

interface Engine<C extends Connection> {
  readonly connector: (target: string, access: "write") => C;
  readonly name: string;
  readonly runScriptBody: (connection: C, sql: string, historyName: string) => void;
  readonly skip?: string | boolean | undefined;
}

interface Candidate {
  readonly after?: string;
  readonly before?: string;
  /** What the candidate leaves in the final table definition. */
  readonly leftover?: RegExp;
  /** The error on a row that does not fit. */
  readonly message: string;
  readonly name: string;
  /** The replacement table, without its name. */
  readonly replacement?: string;
  /** Whether the engine itself ends the transaction, before the driver's `ROLLBACK`. */
  readonly rollsBack: boolean;
  readonly select?: string;
}

const fits = `typeof("v") = 'integer'`;

const raising = (name: string, expression: string, message: string): Candidate => ({
  message,
  name,
  rollsBack: false,
  select: `CASE WHEN ${fits} THEN "v" ELSE ${expression} END`,
});

const trigger = (action: "ABORT" | "ROLLBACK"): Candidate => ({
  after: 'DROP TRIGGER temp."__fit";',
  before: `CREATE TEMP TRIGGER "__fit" BEFORE INSERT ON "main"."__new_t" WHEN NOT typeof(NEW."v") = 'integer' BEGIN SELECT RAISE(${action}, 'fit: main.t.v'); END;`,
  message: "fit: main.t.v",
  name: `a temporary trigger with RAISE(${action})`,
  rollsBack: action === "ROLLBACK",
});

const candidates: readonly Candidate[] = [
  raising("integer overflow in ELSE", "abs(-9223372036854775807 - 1)", "integer overflow"),
  raising("json('x') in ELSE", "json('x')", "malformed JSON"),
  raising("a bad JSON path in ELSE", "json_extract('{}', 'main.t.v')", "bad JSON path: 'main.t.v'"),
  {
    leftover: /CONSTRAINT "fit: main\.t\.v" CHECK/,
    message: "CHECK constraint failed: fit: main.t.v",
    name: "a CHECK on the new table",
    replacement: `("v" INTEGER CONSTRAINT "fit: main.t.v" CHECK (typeof("v") = 'integer'))`,
    rollsBack: true,
  },
  trigger("ABORT"),
  trigger("ROLLBACK"),
  {
    leftover: /STRICT/,
    message: "cannot store TEXT value in INTEGER column __new_t.v",
    name: "a STRICT target type",
    replacement: '("v" INTEGER) STRICT',
    rollsBack: false,
  },
];

const parent = 'CREATE TABLE "t" ("v" BLOB);';

const script = (candidate: Candidate): string =>
  [
    "BEGIN;",
    `CREATE TABLE "main"."__new_t" ${candidate.replacement ?? '("v" INTEGER)'};`,
    candidate.before,
    `INSERT OR ROLLBACK INTO "main"."__new_t" ("v") SELECT ${candidate.select ?? '"v"'} FROM "main"."t";`,
    candidate.after,
    'DROP TABLE "main"."t";',
    'ALTER TABLE "main"."__new_t" RENAME TO "t";',
    "COMMIT;",
  ]
    .filter((line) => line !== undefined)
    .join("\n");

export const foldedGuardProbes = <C extends Connection>(engine: Engine<C>): void => {
  /** Runs `sql` in a driver-owned transaction over a table holding `rows`. */
  const apply = (rows: string, sql: string) => {
    const connection = engine.connector(":memory:", "write");
    try {
      connection.exec(`${parent} INSERT INTO t VALUES ${rows};`);
      connection.exec("BEGIN IMMEDIATE");
      let message: string | undefined;
      try {
        engine.runScriptBody(connection, sql, "__uncutsql_migrations");
      } catch (cause) {
        message = cause instanceof Error ? cause.message : String(cause);
      }
      const open = connection.inTransaction();
      if (open) {
        connection.exec(message === undefined ? "COMMIT" : "ROLLBACK");
      }
      const strings = (query: string, key: string) =>
        connection.all(query).map((row) => String(row[key]));
      return {
        definitions: strings("SELECT sql FROM main.sqlite_schema", "sql"),
        message,
        open,
        temporary: strings("SELECT name FROM temp.sqlite_schema", "name"),
        values: connection.all("SELECT v FROM t ORDER BY rowid").map(({ v }) => v),
      };
    } finally {
      connection.close();
    }
  };

  for (const candidate of candidates) {
    test(`${engine.name} folded guard probe: ${candidate.name}`, { skip: engine.skip }, () => {
      const sql = script(candidate);

      const refused = apply("(1), ('12abc')", sql);
      assert.equal(refused.message, candidate.message);
      assert.equal(refused.open, !candidate.rollsBack);
      assert.deepEqual(refused.values, [1, "12abc"]);
      assert.deepEqual(refused.definitions, [parent.slice(0, -1)]);
      assert.deepEqual(refused.temporary, []);

      const applied = apply("(1), (2)", sql);
      assert.equal(applied.message, undefined);
      assert.deepEqual(applied.values, [1, 2]);
      assert.deepEqual(applied.temporary, []);
      assert.equal(applied.definitions.length, 1);
      if (candidate.leftover) {
        assert.match(applied.definitions[0]!, candidate.leftover);
      } else {
        assert.doesNotMatch(applied.definitions[0]!, /CHECK|STRICT|__fit/);
      }

      const replayed = Effect.runSync(
        Effect.result(
          Effect.flatMap(Effect.forEach([parent, sql], dialect.parse), (documents) =>
            dialect.toDatabaseSchema(dialect.combineSchemas!(documents)),
          ),
        ),
      );
      assert.ok(Result.isSuccess(replayed), JSON.stringify(replayed));
    });
  }

  test(`${engine.name} folded guard probe: affinity and NULL`, { skip: engine.skip }, () => {
    for (const candidate of candidates.filter(({ select }) => select === undefined)) {
      // The CHECK, the trigger and STRICT see the value after the column converted it.
      const converted = apply("('12')", script(candidate));
      assert.deepEqual([converted.message, converted.values], [undefined, [12]], candidate.name);
    }
    // A predicate that is NULL goes to `ELSE`, passes a CHECK and does not fire a trigger.
    const unknown = (parts: Partial<Candidate>) =>
      apply("(NULL)", script({ message: "", name: "", rollsBack: false, ...parts })).message;
    assert.equal(
      unknown({ select: `CASE WHEN "v" > 0 THEN "v" ELSE json('x') END` }),
      "malformed JSON",
    );
    assert.equal(unknown({ replacement: '("v" INTEGER CHECK ("v" > 0))' }), undefined);
    assert.equal(
      unknown({
        after: 'DROP TRIGGER temp."__fit";',
        before: `CREATE TEMP TRIGGER "__fit" BEFORE INSERT ON "main"."__new_t" WHEN NOT NEW."v" > 0 BEGIN SELECT RAISE(ABORT, 'fit'); END;`,
      }),
      undefined,
    );
  });
};
