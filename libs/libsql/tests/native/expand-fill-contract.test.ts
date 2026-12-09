// The shared SQLite expand, fill and contract lowering (ADR 0047) through the libSQL dialect,
// executed on the pinned engine. libSQL is experimental, so `generate` refuses a `migrate` answer
// there: the decisions are resolved here instead.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  checkDataFlows,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import { MigrationPlanError } from "@uncutsql/sqlite";

import { dialect } from "../../src/index.ts";
import { nativeEngine } from "./engine.ts";
import type { LibsqlDatabase } from "./engine.ts";

const engine = nativeEngine();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: engine.skip }, body);
};

/** The libSQL lowering from one schema source to another, every question answered `migrate`. */
const lowered = (before: string, after: string) =>
  Effect.gen(function* () {
    const previous = yield* dialect.toDatabaseSchema(yield* dialect.parse(before));
    const next = yield* dialect.toDatabaseSchema(yield* dialect.parse(after));
    const pending = yield* prepareMigrationDecisions(previous, next, dialect.typeChange);
    const decisions = pending.decisions.map((decision) => ({
      ...decision,
      resolution: { action: "migrate" as const },
    }));
    const { diff } = yield* resolveMigrationDecisions(
      previous,
      next,
      { ...pending, decisions },
      dialect.typeChange,
    );
    return yield* dialect.lowerMigration(planDatabaseMigration(diff), previous, next);
  });

const script = (before: string, after: string): string =>
  Effect.runSync(Effect.flatMap(lowered(before, after), dialect.encodeMigration));

/** What finalize's checks on the net flow (ADR 0048 Decision 7) refuse in `up`. */
const losses = (before: string, up: string) =>
  Effect.runSync(
    Effect.gen(function* () {
      const parts = [yield* dialect.parse(before), yield* dialect.parse(up)];
      const combined = dialect.combineSchemas!(parts);
      const flows = yield* dialect.toDataFlow!(combined);
      return checkDataFlows({
        after: yield* dialect.toDatabaseSchema(combined),
        answers: [],
        flows: flows.filter((flow) => flow.document === 1),
        schema: yield* dialect.toDatabaseSchema(parts[0]!),
        typeChange: dialect.typeChange,
      }).refusals;
    }),
  );

/**
 * The script with `fill` written after its `-- Fill: …` lines, which finalize accepts unless the
 * fill is empty.
 */
const filled = (before: string, draft: string, fill: string): string => {
  assert.match(draft, /^-- Fill: write the data step here\.$[^]*^-- Contract$/m);
  const up = draft.replace(/^-- Contract$/m, () => `${fill}\n-- Contract`);
  assert.equal(losses(before, up).length === 0, fill !== "", JSON.stringify(losses(before, up)));
  return up;
};

const rows = (database: LibsqlDatabase, sql: string): unknown[] =>
  database
    .prepare(sql)
    .all()
    .map((row) => ({ ...(row as object) }));

const schema = (database: LibsqlDatabase) =>
  rows(database, "SELECT name, sql FROM sqlite_schema ORDER BY name") as {
    name: string;
    sql: string;
  }[];

const columns = (database: LibsqlDatabase, table: string): unknown[] =>
  rows(
    database,
    `SELECT name, type, "notnull" AS required FROM pragma_table_info('${table}') ORDER BY cid`,
  );

const column = (name: string, type: string, required = 0) => ({ name, required, type });

/** The tables that a script rebuilds, one entry per rebuild. */
const rebuilt = (draft: string): string[] => {
  const created = draft.match(/^CREATE TABLE "main"\."__uncutsql_rebuild\w*"/gm) ?? [];
  const renamed = Array.from(
    draft.matchAll(/^ALTER TABLE "main"\."__uncutsql_rebuild\w*" RENAME TO "(\w+)";$/gm),
    (match) => match[1]!,
  );
  assert.equal(created.length, renamed.length, draft);
  return renamed.sort();
};

native("a split column carries its data", () =>
  engine.withFile((database) => {
    const before = "CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT);";
    database.exec(before);
    database.exec("INSERT INTO users VALUES (1, 'Ada Lovelace'), (2, 'Alan Turing')");
    const draft = script(
      before,
      "CREATE TABLE users (id INTEGER PRIMARY KEY, first_name TEXT, last_name TEXT);",
    );
    assert.match(draft, /^-- main\.users\.full_name still holds the old values\.$/m);
    assert.deepEqual(rebuilt(draft), ["users"]);
    database.exec(
      filled(
        before,
        draft,
        `UPDATE users SET
  first_name = substr(full_name, 1, instr(full_name, ' ') - 1),
  last_name = substr(full_name, instr(full_name, ' ') + 1);`,
      ),
    );
    assert.deepEqual(rows(database, "SELECT * FROM users ORDER BY id"), [
      { first_name: "Ada", id: 1, last_name: "Lovelace" },
      { first_name: "Alan", id: 2, last_name: "Turing" },
    ]);
    assert.deepEqual(columns(database, "users"), [
      column("id", "INTEGER"),
      column("first_name", "TEXT"),
      column("last_name", "TEXT"),
    ]);
    assert.deepEqual(
      schema(database).map(({ name }) => name),
      ["users"],
    );
  }),
);

const priced = {
  after: "CREATE TABLE items (id INTEGER PRIMARY KEY, cents INTEGER NOT NULL);",
  before: "CREATE TABLE items (id INTEGER PRIMARY KEY, price REAL);",
  seed: "INSERT INTO items VALUES (1, 1.5), (2, 20.25)",
};

native("a new NOT NULL column is filled from existing data", () =>
  engine.withFile((database) => {
    database.exec(priced.before);
    database.exec(priced.seed);
    const draft = script(priced.before, priced.after);
    // Relaxed until the contract rebuild.
    assert.match(draft, /^ALTER TABLE "main"\."items" ADD COLUMN "cents" INTEGER;$/m);
    assert.deepEqual(rebuilt(draft), ["items"]);
    database.exec(
      filled(priced.before, draft, "UPDATE items SET cents = CAST(price * 100 AS INTEGER);"),
    );
    assert.deepEqual(rows(database, "SELECT * FROM items ORDER BY id"), [
      { cents: 150, id: 1 },
      { cents: 2025, id: 2 },
    ]);
    assert.deepEqual(columns(database, "items"), [
      column("id", "INTEGER"),
      column("cents", "INTEGER", 1),
    ]);
  }),
);

native("an unfilled NOT NULL column aborts and rolls back", () =>
  engine.withFile((database) => {
    database.exec(priced.before);
    database.exec(priced.seed);
    const state = () => ({
      rows: rows(database, "SELECT * FROM items ORDER BY id"),
      schema: schema(database),
    });
    const previous = state();
    assert.throws(
      () => database.exec(filled(priced.before, script(priced.before, priced.after), "")),
      /NOT NULL constraint failed/,
    );
    assert.equal(database.inTransaction, false);
    assert.deepEqual(state(), previous);
  }),
);

for (const [mode, options] of [
  ["STRICT", " STRICT"],
  ["non-STRICT", ""],
] as const) {
  native(`an authored TEXT to INTEGER conversion, ${mode}`, () =>
    engine.withFile((database) => {
      const table = (type: string) =>
        `CREATE TABLE people (id INTEGER PRIMARY KEY, age ${type})${options};`;
      database.exec(table("TEXT"));
      database.exec("INSERT INTO people VALUES (1, '36 years'), (2, '41 years'), (3, NULL)");
      const draft = script(table("TEXT"), table("INTEGER"));
      assert.match(draft, /RENAME COLUMN "age" TO "__uncutsql_old_age";/);
      assert.match(draft, /^-- main\.people\.__uncutsql_old_age still holds the old values\.$/m);
      assert.deepEqual(rebuilt(draft), ["people"]);
      database.exec(
        filled(
          table("TEXT"),
          draft,
          "UPDATE people SET age = CAST(replace(__uncutsql_old_age, ' years', '') AS INTEGER);",
        ),
      );
      assert.deepEqual(
        rows(database, "SELECT id, age, typeof(age) AS stored FROM people ORDER BY id"),
        [
          { age: 36, id: 1, stored: "integer" },
          { age: 41, id: 2, stored: "integer" },
          { age: null, id: 3, stored: "null" },
        ],
      );
      assert.deepEqual(columns(database, "people"), [
        column("id", "INTEGER"),
        column("age", "INTEGER"),
      ]);
      const [people] = schema(database);
      assert.equal(people!.sql.endsWith(" STRICT"), mode === "STRICT");
      assert.doesNotMatch(people!.sql, /__uncutsql/);
    }),
  );
}

native("each changed table is rebuilt exactly once", () =>
  engine.withFile((database) => {
    const before = `CREATE TABLE users (id INTEGER PRIMARY KEY, full_name TEXT, age TEXT);
CREATE TABLE orders (id INTEGER PRIMARY KEY, total TEXT, note TEXT);`;
    database.exec(before);
    database.exec(`INSERT INTO users VALUES (1, 'Ada', '36');
INSERT INTO orders VALUES (7, '12', 'gift')`);
    const draft = script(
      before,
      `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER NOT NULL);
CREATE TABLE orders (id INTEGER PRIMARY KEY, total INTEGER NOT NULL, label TEXT NOT NULL);`,
    );
    assert.deepEqual(rebuilt(draft), ["orders", "users"]);
    database.exec(
      filled(
        before,
        draft,
        `UPDATE users SET name = full_name, age = CAST(__uncutsql_old_age AS INTEGER);
UPDATE orders SET total = CAST(__uncutsql_old_total AS INTEGER), label = note;`,
      ),
    );
    assert.deepEqual(rows(database, "SELECT * FROM users"), [{ age: 36, id: 1, name: "Ada" }]);
    assert.deepEqual(rows(database, "SELECT * FROM orders"), [{ id: 7, label: "gift", total: 12 }]);
  }),
);

native("lowering refuses a temporary name collision", async () => {
  const table = (type: string) => `CREATE TABLE t (a ${type}, __uncutsql_old_a TEXT);`;
  const error = Effect.runSync(Effect.flip(lowered(table("TEXT"), table("INTEGER"))));
  assert.ok(error instanceof MigrationPlanError);
  assert.deepEqual(
    error.diagnostics.map(({ code }) => code),
    ["TemporaryNameCollision"],
  );
  assert.match(error.message, /column "__uncutsql_old_a" already exists/);
});
