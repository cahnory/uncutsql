// The libSQL model (ADR 0017 Decision 4): modelConformance over SQLite's valid corpus and libSQL's
// fixtures, the dialect record, and isolation of SQLite's default model and scripts.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { captureIsolation, modelConformance, replayConformance } from "@uncutsql/conformance";
import type { SchemaFixture } from "@uncutsql/conformance";
import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import {
  encodeMigration,
  lowerMigration,
  schema as sqliteSchema,
  toDatabaseSchema,
} from "@uncutsql/sqlite";
import { differences, equivalences, schemas } from "@uncutsql/sqlite/conformance";

/** libSQL's own valid schemas: RANDOM ROWID, vector columns and vector indexes. */
const libsqlSchemas: readonly SchemaFixture[] = [
  {
    file: "libsql/random-rowid.sql",
    text: `CREATE TABLE "t" ("id" INTEGER PRIMARY KEY, "a" TEXT NOT NULL) RANDOM ROWID;
CREATE TABLE "s" ("id" INTEGER PRIMARY KEY, "a" TEXT) STRICT, RANDOM ROWID;`,
  },
  {
    file: "libsql/vector.sql",
    text: `CREATE TABLE "v" ("id" INTEGER PRIMARY KEY, "e" F32_BLOB(3), "f" float64 ( 4 ), "x" INTEGER);
CREATE INDEX "vi" ON "v" (libsql_vector_idx("e", 'metric=cosine', 'compress_neighbors=float8'));
CREATE UNIQUE INDEX "vf" ON "v" (libsql_vector_idx("f") DESC) WHERE "x" > 0;`,
  },
];

const describe = <A, E>(effect: Effect.Effect<A, E>): string => {
  const result = Effect.runSync(Effect.result(effect));
  return Result.isSuccess(result)
    ? JSON.stringify(result.success)
    : `rejected: ${String(result.failure)}`;
};

/** SQLite's model of each fixture and its creation script, from the default instances. */
const sqliteOutputs = (): ReadonlyMap<string, string> =>
  new Map(
    schemas.map((fixture) => {
      const effect = Effect.gen(function* () {
        const model = yield* toDatabaseSchema(yield* sqliteSchema.decode(fixture.text));
        const empty = yield* toDatabaseSchema([]);
        const migration = planDatabaseMigration(yield* diffDatabases(empty, model));
        const plan = yield* lowerMigration(migration, empty, model);
        return [model, yield* encodeMigration(plan)];
      });
      return [fixture.file, describe(effect)] as const;
    }),
  );

// Taken before `@uncutsql/libsql`'s model and lowering are built in this process.
const isolation = captureIsolation({ corpus: sqliteOutputs, sharedState: () => ({}) });

const libsql = await import("../src/index.ts");

modelConformance("libSQL", {
  dialect: libsql.dialect,
  fromDatabaseSchema: libsql.fromDatabaseSchema,
  schemas: [...schemas, ...libsqlSchemas],
});

/** Fixtures the static replay cannot read yet, with the slice of ADR 0036 expected to fix each. */
const notReplayableYet: Readonly<Record<string, string>> = {
  "apps/demo/examples/evolution/schema-expand.sql": "S3-5",
  "apps/demo/examples/evolution/schema-next.sql": "S3-5",
  "apps/demo/examples/evolution/schema-renamed.sql": "S3-5",
  "apps/demo/examples/evolution/schema.sql": "S3-2",
  "equivalence/add-column": "S3-3",
  "equivalence/drop-index": "S3-2",
  "equivalence/drop-table": "S3-2",
  "equivalence/rename-table": "S3-3",
  "equivalence/transaction": "S3-1",
  "libsql/random-rowid.sql": "S3-2",
  "libsql/vector.sql": "S3-2",
  "tests/fixtures/schema/valid/indexes.sql": "S3-2",
  "tests/fixtures/schema/valid/main-qualified.sql": "S3-5",
  "tests/fixtures/schema/valid/tables.sql": "S3-2",
  "tests/fixtures/schema/valid/triggers.sql": "S3-5",
  "tests/fixtures/schema/valid/views.sql": "S3-5",
};

replayConformance(
  "libSQL",
  {
    dialect: libsql.dialect,
    differences,
    equivalences,
    fromDatabaseSchema: libsql.fromDatabaseSchema,
    schemas: [...schemas, ...libsqlSchemas],
  },
  notReplayableYet,
);

test("libSQL: the dialect record", () => {
  const { dialect } = libsql;
  assert.equal(dialect.name, "libsql");
  assert.equal(dialect.supportsDropGuards, true);
  assert.equal(dialect.parse, libsql.schema.decode);
  assert.equal(dialect.format, libsql.schema.encode);
  assert.equal(dialect.toDatabaseSchema, libsql.toDatabaseSchema);
  assert.equal(dialect.lowerMigration, libsql.lowerMigration);
  assert.equal(dialect.encodeMigration, libsql.encodeMigration);
  assert.equal(dialect.resolveSemanticSchema, libsql.resolveSemanticSchema);
  assert.equal("languageService" in dialect, false);
  assert.deepEqual(dialect.combineSchemas!([[{ _tag: "x" }], [{ _tag: "y" }]] as never), [
    { _tag: "x" },
    { _tag: "y" },
  ]);
});

test("libSQL: RANDOM ROWID is the model key sqlite:RANDOM ROWID", () => {
  const model = Effect.runSync(
    Effect.flatMap(libsql.dialect.parse(libsqlSchemas[0]!.text), (ast) =>
      libsql.toDatabaseSchema(ast),
    ),
  );
  assert.deepEqual(
    model.tables.map((table) => table.options),
    [{ "sqlite:RANDOM ROWID": true }, { "sqlite:RANDOM ROWID": true, "sqlite:STRICT": true }],
  );
});

test("libSQL: building and using the libSQL model leaves SQLite's model and scripts unchanged", () => {
  for (const fixture of libsqlSchemas) {
    Effect.runSync(
      Effect.flatMap(libsql.dialect.parse(fixture.text), (ast) => libsql.toDatabaseSchema(ast)),
    );
  }
  isolation.assertUnchanged();
  assert.equal(isolation.corpus.size, schemas.length);
});
