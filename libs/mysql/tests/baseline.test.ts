// The baseline writer of `compact` (ADR 0065 Decision 12.6). Its native execution lives in
// `native.test.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { diffStructures } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { baselineMigration, dialect, toDatabaseSchema } from "../src/index.ts";
import type { TableRows } from "../src/index.ts";
import { baselineCases, rowsOf, text } from "./native/baseline.ts";
import { migrationScript, modelOf } from "./native/migrations.ts";

const header =
  "-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.";

const baseline = (model: DatabaseSchema, rows: readonly TableRows[] = []): string =>
  Effect.runSync(baselineMigration(model, rows));

const statements = (script: string) => Effect.runSync(dialect.parse(script));

/** Asserts that the script replays statically to `model`, as `uncutsql verify` checks. */
const replaysTo = (script: string, model: DatabaseSchema) => {
  const replayed = Effect.runSync(toDatabaseSchema(statements(script), "after"));
  assert.deepEqual(Effect.runSync(diffStructures(dialect, replayed, model)).changes, []);
};

for (const { name, rows, schema, script } of baselineCases) {
  test(`a baseline ${name}`, () => {
    const model = modelOf(schema);
    const written = baseline(model, rows);
    assert.equal(written, [header, ...script].join("\n"));
    replaysTo(written, model);
    // Without rows the baseline is the ordinary first migration, which entries without values
    // leave unchanged.
    const first = migrationScript({ tables: [] }, model);
    assert.equal(baseline(model), first);
    assert.equal(
      baseline(
        model,
        rows.map((entry) => ({ ...entry, values: [] })),
      ),
      first,
    );
    replaysTo(first, model);
  });
}

test("a baseline keeps quotes, backslashes, NUL and line breaks of strings on one line", () => {
  const model = modelOf("CREATE TABLE s (v TEXT)");
  const values = ["it's", 'say "hi"', "back\\slash", "\\\n", "nul\0", "a\r\nb", "\\n"];
  const written = baseline(model, [rowsOf("s", ["v"], ...values.map((value) => [text(value)]))]);
  const insert = written.split("\n").at(-1)!;
  assert.equal(
    insert,
    String.raw`INSERT INTO s (v) VALUES ('it''s'), ('say "hi"'), ('back\\slash'), ('\\\n'), ('nul\0'), ('a\r\nb'), ('\\n');`,
  );
  const parsed = statements(written).at(-1)!;
  assert.ok(parsed._tag === "Insert");
  assert.deepEqual(
    parsed.values,
    values.map((value) => [text(value)]),
  );
  replaysTo(written, model);
});

test("a baseline refuses rows of a table that its model lacks", () => {
  const model = modelOf("CREATE TABLE t (a INT)");
  const result = Effect.runSync(
    Effect.result(
      baselineMigration(model, [rowsOf("missing", ["a"], [{ _tag: "NullLiteral" } as const])]),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.equal(
    result.failure.message,
    "Cannot write the baseline: it has rows of table missing, which the model does not have",
  );
  assert.equal(baseline(model, [rowsOf("missing", ["a"])]), baseline(model));
});
