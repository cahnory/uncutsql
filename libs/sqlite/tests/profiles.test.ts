// The model and grammar fields of `sqliteModel` and `sqliteLowering` (ADR 0017 Decision 4), with
// a made-up option, so the tests depend on no dialect derived from SQLite.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import {
  encodeMigration,
  fromDatabaseSchema,
  grammar,
  lowerMigration,
  schema,
  sqliteGrammar,
  sqliteLowering,
  sqliteModel,
  sqliteModelProfile,
  toDatabaseSchema,
} from "../src/index.ts";
import type { SqliteLowering, SqliteModel, TableOption } from "../src/index.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): A => Effect.runSync(effect);
const failure = <A, E>(effect: Effect.Effect<A, E>): E => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result));
  return result.failure;
};

type FooOption = TableOption | "FOO BAR";
const foo = sqliteGrammar({ tableOptions: (base) => [...base, "FOO BAR"] });
const fooModel: SqliteModel<FooOption> = sqliteModel({
  grammar: foo,
  tableOptions: {
    ...sqliteModelProfile.tableOptions,
    "FOO BAR": "test:FOO BAR",
  },
});
const fooLowering = sqliteLowering({ grammar: foo, model: fooModel });

const modelOf = (source: string): DatabaseSchema =>
  run(
    Effect.flatMap(foo.schema.decode(source), (statements) =>
      fooModel.toDatabaseSchema(statements),
    ),
  );

const script = (lowering: SqliteLowering, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.gen(function* () {
    const diff = yield* diffDatabases(before, after);
    const plan = yield* lowering.lowerMigration(planDatabaseMigration(diff), before, after);
    return yield* lowering.encodeMigration(plan);
  });

test("sqliteModel: the default profile is SQLite's options under sqlite: keys", () => {
  assert.deepEqual(sqliteModelProfile.tableOptions, {
    STRICT: "sqlite:STRICT",
    "WITHOUT ROWID": "sqlite:WITHOUT ROWID",
  });
  assert.equal(sqliteModelProfile.grammar, grammar);
  const source = `CREATE TABLE "t" ("a" INTEGER PRIMARY KEY) WITHOUT ROWID, STRICT;`;
  const statements = run(schema.decode(source));
  const model = run(toDatabaseSchema(statements));
  assert.deepEqual(run(sqliteModel().toDatabaseSchema(statements)), model);
  assert.deepEqual(Object.keys(model.tables[0]!.options), [
    "sqlite:STRICT",
    "sqlite:WITHOUT ROWID",
  ]);
  assert.deepEqual(run(sqliteModel().fromDatabaseSchema(model)), run(fromDatabaseSchema(model)));
});

test("sqliteModel: tableOptions maps a grammar's option word to its model key and back", () => {
  const source = `CREATE TABLE "t" ("a" INTEGER) FOO BAR, STRICT;`;
  const model = modelOf(source);
  assert.deepEqual(model.tables[0]!.options, {
    "sqlite:STRICT": true,
    "test:FOO BAR": true,
  });
  const restored = run(fooModel.fromDatabaseSchema(JSON.parse(JSON.stringify(model))));
  assert.equal(
    run(foo.schema.encode(restored)),
    `CREATE TABLE "main"."t" ("a" INTEGER) STRICT, FOO BAR;`,
  );
  assert.deepEqual(run(fooModel.toDatabaseSchema(restored)), model);
  // The default model knows neither the key nor the word.
  assert.ok(failure(fromDatabaseSchema(model)) instanceof EncodeError);
});

test("sqliteModel: the grammar field writes and rereads the tables", () => {
  // A model key that the default grammar cannot write: the model's grammar must be the one used.
  const model = modelOf(`CREATE TABLE "t" ("a") FOO BAR;`);
  const wrongGrammar = sqliteModel({
    tableOptions: {
      ...sqliteModelProfile.tableOptions,
      "FOO BAR": "test:FOO BAR",
    } as never,
  });
  assert.ok(failure(wrongGrammar.fromDatabaseSchema(model)) instanceof EncodeError);
});

test("sqliteModel: every option word needs a distinct key", () => {
  assert.throws(
    () =>
      sqliteModel({
        grammar: foo,
        tableOptions: sqliteModelProfile.tableOptions as never,
      }),
    /no key for FOO BAR/,
  );
  assert.throws(
    () =>
      sqliteModel({
        grammar: foo,
        tableOptions: {
          ...sqliteModelProfile.tableOptions,
          "FOO BAR": "sqlite:STRICT",
        },
      }),
    /two option words to one key/,
  );
});

test("sqliteLowering: adding or removing a profile option rebuilds with the profile grammar", () => {
  const plain = modelOf(`CREATE TABLE "t" ("id" INTEGER PRIMARY KEY, "a" TEXT);`);
  const option = modelOf(`CREATE TABLE "t" ("id" INTEGER PRIMARY KEY, "a" TEXT) FOO BAR;`);
  const added = run(script(fooLowering, plain, option));
  assert.match(
    added,
    /CREATE TABLE "main"\."__uncutsql_rebuild" \("id" INTEGER PRIMARY KEY, "a" TEXT\) FOO BAR;\nINSERT OR ROLLBACK INTO "main"\."__uncutsql_rebuild" \("id", "a"\) SELECT "id", "a" FROM "main"\."t";/,
  );
  const removed = run(script(fooLowering, option, plain));
  assert.match(
    removed,
    /CREATE TABLE "main"\."__uncutsql_rebuild" \("id" INTEGER PRIMARY KEY, "a" TEXT\);/,
  );
  // The default lowering reads models with the default model, which refuses the key.
  assert.ok(
    failure(script({ encodeMigration, lowerMigration }, plain, option)) instanceof EncodeError,
  );
  // With the model alone, the plan holds the option, and the default grammar cannot write it.
  const modelOnly = sqliteLowering({ model: fooModel });
  assert.ok(failure(script(modelOnly, plain, option)) instanceof EncodeError);
});

test("sqliteLowering: the default model and grammar given explicitly change no script", () => {
  const before = run(
    Effect.flatMap(schema.decode(`CREATE TABLE "t" ("a" TEXT) STRICT;`), toDatabaseSchema),
  );
  const after = run(
    Effect.flatMap(
      schema.decode(`CREATE TABLE "t" ("a" TEXT, "b" INTEGER) WITHOUT ROWID, STRICT;`),
      toDatabaseSchema,
    ),
  );
  const explicit = sqliteLowering({ grammar, model: sqliteModel() });
  const expected = run(script({ encodeMigration, lowerMigration }, before, after));
  assert.equal(run(script(explicit, before, after)), expected);
  assert.equal(run(script(fooLowering, before, after)), expected);
});
