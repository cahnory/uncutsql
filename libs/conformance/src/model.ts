import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { decodeDatabaseSchema, diffDatabases, planDatabaseMigration } from "@uncutsql/core";
import type { DatabaseSchema, Dialect } from "@uncutsql/core";

/** A valid schema file of a dialect, by path relative to the dialect's package. */
export interface SchemaFixture {
  readonly file: string;
  readonly text: string;
}

/**
 * A dialect as the model checks see it. `Plan` is the dialect's physical migration plan; it
 * is inferred from the record. Every effect fails with an `Error` and needs no service.
 */
export interface DialectUnderTest<Ast, Plan = unknown> {
  readonly dialect: Dialect<Ast, Plan, Error>;
  readonly fromDatabaseSchema: (model: DatabaseSchema) => Effect.Effect<Ast, Error>;
  readonly schemas: readonly SchemaFixture[];
}

// oxlint-disable-next-line workspace/no-throw -- test support: a node:test case fails only by throwing, so the effect's error fails the calling test
const run = <A>(effect: Effect.Effect<A, Error>): A => Effect.runSync(effect);

/** `parse → format → parse` gives an equal AST, and formatting the reparsed AST is stable. */
export const checkFormatting = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  fixture: SchemaFixture,
): void => {
  const { dialect } = subject;
  const parsed = run(dialect.parse(fixture.text));
  const formatted = run(dialect.format(parsed));
  const reparsed = run(dialect.parse(formatted));
  assert.deepEqual(reparsed, parsed, `${fixture.file}: parse → format → parse`);
  assert.equal(run(dialect.format(reparsed)), formatted, `${fixture.file}: formatting`);
};

/**
 * `toDatabaseSchema → JSON → decodeDatabaseSchema → fromDatabaseSchema → toDatabaseSchema`
 * returns an equal model, which diffs empty against the original and plans no procedure.
 */
export const checkModel = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  fixture: SchemaFixture,
): void => {
  const { dialect } = subject;
  const model = run(
    Effect.flatMap(dialect.parse(fixture.text), (ast) => dialect.toDatabaseSchema(ast)),
  );
  const decoded = run(decodeDatabaseSchema(JSON.parse(JSON.stringify(model))));
  const restored = run(
    Effect.flatMap(subject.fromDatabaseSchema(decoded), (ast) => dialect.toDatabaseSchema(ast)),
  );
  assert.deepEqual(restored, model, `${fixture.file}: restored model`);
  const diff = run(diffDatabases(model, restored));
  assert.deepEqual(diff.changes, [], `${fixture.file}: diff after restoration`);
  assert.deepEqual(
    planDatabaseMigration(diff).procedures,
    [],
    `${fixture.file}: procedures after restoration`,
  );
};

/**
 * Registers the model checks of a dialect: one test that the corpus is not empty, then per
 * schema fixture one formatting test and one model restoration test.
 */
export const modelConformance = <Ast, Plan>(
  name: string,
  subject: DialectUnderTest<Ast, Plan>,
): void => {
  test(`${name}: the schema corpus is not empty and its files are unique`, () => {
    assert.ok(subject.schemas.length > 0, "no schema fixture");
    const files = subject.schemas.map((fixture) => fixture.file);
    assert.equal(new Set(files).size, files.length, "duplicate schema fixture file");
  });
  for (const fixture of subject.schemas) {
    test(`${name}: ${fixture.file} parses, formats and parses to the same AST`, () => {
      checkFormatting(subject, fixture);
    });
    test(`${name}: ${fixture.file} survives model JSON restoration with an empty diff`, () => {
      checkModel(subject, fixture);
    });
  }
};
