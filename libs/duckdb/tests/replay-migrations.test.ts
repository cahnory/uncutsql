// Static replay of the migration cases (ADR 0036 slice S7-3): the golden up script after the
// before schema gives the after structure, and a down after the up gives the before one.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect } from "effect";

import { diffStructures, planDownMigration } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";

import { dialect } from "../src/index.ts";
import { caseModel, caseResolutions, script, upMigration } from "./workflow.ts";

const root = new URL("./fixtures/migrations/", import.meta.url);

const cases = globSync("*/expected.sql", { cwd: root })
  .map((file) => file.slice(0, -"/expected.sql".length))
  .toSorted();

const replay = (documents: readonly string[]): DatabaseSchema =>
  Effect.runSync(
    Effect.flatMap(
      Effect.forEach(documents, (text) => dialect.parse(text)),
      (parts) => dialect.toDatabaseSchema(dialect.combineSchemas!(parts)),
    ),
  );

const assertEqualStructures = (expected: DatabaseSchema, actual: DatabaseSchema) => {
  const diff = Effect.runSync(diffStructures(dialect, expected, actual));
  assert.deepEqual(diff.changes, []);
};

test("the migration cases include rebuilds", () => {
  assert.ok(cases.filter((name) => name.startsWith("rebuild-")).length >= 7);
});

for (const name of cases) {
  const directory = new URL(`${name}/`, root);
  const text = (file: string) => readFileSync(new URL(file, directory), "utf8");
  if (!existsSync(new URL("before.sql", directory))) {
    continue;
  }

  test(`migrations/${name}: the up and down scripts replay statically`, () => {
    const before = caseModel(directory, "before");
    const after = caseModel(directory, "after");
    const up = text("expected.sql");
    assertEqualStructures(after, replay([text("before.sql"), up]));

    const down = planDownMigration(upMigration(before, after, caseResolutions(directory)));
    if (typeof down === "string") {
      return;
    }
    const result = Effect.runSync(Effect.result(script(down, after, before)));
    if (result._tag === "Success") {
      assertEqualStructures(before, replay([text("before.sql"), up, result.success]));
    }
  });
}
