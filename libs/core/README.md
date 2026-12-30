# @uncutsql/core

The dialect-independent heart of [UncutSQL](../../README.md): the database model, schema
comparison, migration planning, and the contracts that dialects, drivers and code generators
implement.

**You do not need this package to use UncutSQL.** The CLI depends on it. Install it if you want
to:

- write a **dialect** for another database, or a **driver** for another client;
- write a **code generator** or a **mapper** for `uncutsql codegen`;
- compare schemas or plan migrations from your own code.

```sh
npm install @uncutsql/core effect
```

All operations return [Effect](https://effect.website) values. Core has no dependency other
than Effect: no SQL parser, filesystem or database access.

## The pipeline

```mermaid
flowchart LR
  SQL[Schema SQL] -->|dialect: parse, toDatabaseSchema| Model[DatabaseSchema]
  Model -->|core: diffDatabases, resolveMigrationDecisions| Diff[Diff]
  Diff -->|core: planDatabaseMigration| Procedures[Logical procedures]
  Procedures -->|dialect: lowerMigration, encodeMigration| Migration[Migration SQL]
  Migration -->|driver: MigrationExecutor| DB[(Database)]
```

- **`DatabaseSchema`** is a serializable description of namespaces, tables, columns,
  constraints, indexes, views, triggers, sequences, enums, functions and extensions.
  `decodeDatabaseSchema` validates one restored from JSON.
- **`diffDatabases(before, after)`** reports what changed.
- **`prepareMigrationDecisions`**, **`mergeMigrationDecisions`** and
  **`resolveMigrationDecisions`** turn removals into explicit questions (drop, drop if empty,
  rename, migrate) and validate the answers. Core never guesses a rename.
- **`planDatabaseMigration(diff)`** produces logical procedures (`CreateTable`, `AlterTable`,
  `RenameTable`, …). Each dialect decides how to carry them out.
- **`checkDataFlows`** checks the data statements of a migration file, from the flows a
  dialect's `toDataFlow` gives: what they delete or overwrite, and whether each written value
  fits its column. **`costPreview`** words the cost of each statement: rewrites, rows possibly
  written, scans, index builds, locks and triggers.

```ts
import { Effect } from "effect";

import { planDatabaseMigration, resolveMigrationDecisions } from "@uncutsql/core";
import { dialect } from "@uncutsql/sqlite";

const migrationSql = (beforeSql: string, afterSql: string) =>
  Effect.gen(function* () {
    const before = yield* dialect.toDatabaseSchema(yield* dialect.parse(beforeSql), "before");
    const after = yield* dialect.toDatabaseSchema(yield* dialect.parse(afterSql), "after");
    const { diff } = yield* resolveMigrationDecisions(before, after, undefined, dialect.typeChange);
    const plan = yield* dialect.lowerMigration(planDatabaseMigration(diff), before, after);
    return yield* dialect.encodeMigration(plan);
  });
// migrationSql("create table t (a int)", "create table t (a int, b text)")
// BEGIN;
// ALTER TABLE "main"."t" ADD COLUMN "b" text;
// COMMIT;
```

`resolveMigrationDecisions` fails with a `MigrationDecisionError` when questions about removals
or type changes need answers. Pass the answered document as its third argument.

## Extension contracts

| Contract            | Implemented by                  | Loaded by the CLI from                     |
| ------------------- | ------------------------------- | ------------------------------------------ |
| `Dialect`           | `@uncutsql/sqlite`, …           | the `dialect` export (or default export)   |
| `MigrationExecutor` | `@uncutsql/sqlite-driver`, …    | the `executor` export (or default export)  |
| `MapperPlugin`      | `@uncutsql/typescript`          | the `mapper` export (or default export)    |
| `GeneratorPlugin`   | `@uncutsql/generator-kysely`, … | the `generator` export (or default export) |

Point the configuration at your own module to use it:

```json
{
  "dialect": "./my-dialect.mjs",
  "generators": { "docs": { "plugin": "./my-generator.mjs", "mapper": "app", "output": "./docs" } }
}
```

A dialect can also provide `resolveSemanticSchema`, which derives the facts code generators
rely on (types, nullability, defaults, keys), and its module can export a `languageService` for
the editor.

A mapper can also provide an optional `describe(schema, subject)` that returns a
`MapperSubjectDescription` (language, labelled type texts, definitions and notes) for a table or
column. Core passes the mapped schema through unchanged and checks the returned description; a
mapper without `describe` simply contributes no description.

The full contracts, including migration decision documents and executor helpers, are described
in [DEVELOPMENT.md](DEVELOPMENT.md). The existing dialect and driver packages are the best
examples.

## Utilities

`@uncutsql/core/utils` holds helpers that are not about schemas, shared by the dialects, drivers
and generators: `isRecord`, `stringList`, `stableJson`, `escapeRegExp`, `lowercaseAscii`,
`uppercaseAscii`, `uniqueSorted`, `taggedNodes`, `compareCodePoints` (the order of every sorted
output), `redactUrlTarget` / `redactUrlMessage` (password redaction for URL targets),
`urlWithDatabase` (a URL target with another database) and `earlierFailure` (the error of a failed
run, to put before a cleanup failure).
