// Native migration conformance of the libSQL executor (ADR 0017 Decision 7): SQLite's schemas and
// libSQL's own (RANDOM ROWID, vector indexes) migrate up, tear down, re-apply and roll back on a
// fresh libSQL file. Skipped under UNCUTSQL_LIBSQL=off.
import { migrationConformance } from "@uncutsql/conformance";
import type { NativeTargets, SchemaFixture } from "@uncutsql/conformance";
import { dialect, fromDatabaseSchema } from "@uncutsql/libsql";
import { nativeEngine, withTarget } from "@uncutsql/libsql/native-testing";
import { schemas } from "@uncutsql/sqlite/conformance";

import { executor } from "../../src/index.ts";

const engine = nativeEngine();

const libsqlSchemas: readonly SchemaFixture[] = [
  {
    file: "libsql/random-rowid.sql",
    text: `CREATE TABLE "t" ("id" INTEGER PRIMARY KEY, "a" TEXT NOT NULL) RANDOM ROWID;
CREATE TABLE "s" ("id" INTEGER PRIMARY KEY, "a" TEXT) STRICT, RANDOM ROWID;`,
  },
  {
    file: "libsql/vector.sql",
    text: `CREATE TABLE "v" ("id" INTEGER PRIMARY KEY, "e" F32_BLOB(3), "x" INTEGER);
CREATE INDEX "vi" ON "v" (libsql_vector_idx("e", 'metric=cosine'));`,
  },
];

const targets: NativeTargets = { skip: engine.skip, withTarget };

migrationConformance("libSQL", {
  dialect,
  executor,
  fromDatabaseSchema,
  schemas: [...schemas, ...libsqlSchemas],
  targets,
});
