// ADR 0020 Decision 6 and ADR 0021 Decisions 4 and 5: MariaDB, through the shared MySQL code,
// writes mysql:sqlSecurity and mysql:checkOption, refuses any other view option by name, and
// replaces a view whose characteristics change.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, SchemaValue } from "@uncutsql/core";

import { dialect, fromDatabaseSchema } from "../src/index.ts";

const model = (sql: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast)));
const withOptions = (
  database: DatabaseSchema,
  options: { readonly [key: string]: SchemaValue },
): DatabaseSchema => ({
  ...database,
  views: (database.views ?? []).map((view) => ({ ...view, options })),
});
const lower = (before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.flatMap(diffDatabases(before, after), (diff) =>
    dialect.lowerMigration(planDatabaseMigration(diff), before, after),
  );
const migration = (before: DatabaseSchema, after: DatabaseSchema): string =>
  Effect.runSync(Effect.flatMap(lower(before, after), dialect.encodeMigration)).trim();
const refused = (effect: Effect.Effect<unknown, { readonly message: string }>): string => {
  const result = Effect.runSync(Effect.result(effect));
  assert.ok(Result.isFailure(result), "the model is accepted");
  return result.failure.message;
};

const table = "CREATE TABLE t (id INT PRIMARY KEY, x INT)";
const plain = model(`${table}; CREATE VIEW v AS SELECT x FROM t`);
const tagged = withOptions(plain, { "postgresql:materialized": true });
const expected = /^View v has option postgresql:materialized, which the subset cannot write$/;

test("views without characteristics carry no options and an empty map writes as an absent one", () => {
  assert.ok(plain.views!.every((view) => !Object.hasOwn(view, "options")));
  assert.deepEqual(
    Effect.runSync(fromDatabaseSchema(withOptions(plain, {}))),
    Effect.runSync(fromDatabaseSchema(plain)),
  );
});

test("parsed characteristics model as the ADR 0021 keys, defaults omitted", () => {
  const optionsOf = (view: string) => model(`${table}; ${view}`).views![0]!.options;
  assert.equal(optionsOf("CREATE SQL SECURITY DEFINER VIEW v AS SELECT x FROM t"), undefined);
  assert.deepEqual(
    optionsOf("create sql security invoker view v as select x from t with check option"),
    { "mysql:checkOption": "CASCADED", "mysql:sqlSecurity": "INVOKER" },
  );
  assert.deepEqual(optionsOf("CREATE VIEW v AS SELECT x FROM t WITH LOCAL CHECK OPTION"), {
    "mysql:checkOption": "LOCAL",
  });
});

test("fromDatabaseSchema refuses other options and values with the view and key named", () => {
  assert.match(refused(fromDatabaseSchema(tagged)), expected);
  assert.match(
    refused(
      fromDatabaseSchema(
        withOptions(plain, { "mysql:checkOption": "LOCAL", "postgresql:materialized": true }),
      ),
    ),
    expected,
  );
  assert.match(
    refused(fromDatabaseSchema(withOptions(plain, { "mysql:sqlSecurity": "DEFINER" }))),
    /^View v has mysql:sqlSecurity "DEFINER"; the subset writes only "INVOKER"$/,
  );
  assert.match(
    refused(fromDatabaseSchema(withOptions(plain, { "mysql:checkOption": "NONE" }))),
    /^View v has mysql:checkOption "NONE"; the subset writes only "CASCADED" or "LOCAL"$/,
  );
});

test("the characteristics survive fromDatabaseSchema and the model round trip", () => {
  const options = { "mysql:checkOption": "LOCAL", "mysql:sqlSecurity": "INVOKER" };
  const source = withOptions(plain, options);
  const text = Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(source), (statements) => dialect.format(statements)),
  );
  assert.match(
    text,
    /CREATE SQL SECURITY INVOKER VIEW v AS SELECT x FROM t WITH LOCAL CHECK OPTION/,
  );
  assert.deepEqual(model(text).views![0]!.options, options);
});

test("planned migrations refuse an added or changed foreign view option", () => {
  assert.match(refused(lower(model(table), tagged)), expected);
  assert.match(refused(lower(plain, tagged)), expected);
  assert.equal(migration(plain, withOptions(plain, {})), migration(plain, plain));
});

test("a characteristics-only change replaces the view and its readers in dependency order", () => {
  const views = (first: string) => model(`${table}; ${first}; CREATE VIEW w AS SELECT x FROM v`);
  const before = views("CREATE VIEW v AS SELECT x FROM t");
  for (const after of [
    "CREATE SQL SECURITY INVOKER VIEW v AS SELECT x FROM t",
    "CREATE VIEW v AS SELECT x FROM t WITH LOCAL CHECK OPTION",
  ]) {
    const statements = migration(before, views(after))
      .split("\n")
      .filter((line) => !line.startsWith("--"));
    assert.deepEqual(statements, [
      "DROP VIEW w, v;",
      `${after};`,
      "CREATE VIEW w AS SELECT x FROM v;",
    ]);
    // Back to the defaults recreates the plain view.
    assert.match(migration(views(after), before), /CREATE VIEW v AS SELECT x FROM t;/);
  }
});
