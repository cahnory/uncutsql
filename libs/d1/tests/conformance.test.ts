// Conformance of ADR 0016 Decision 7 for the D1 record: SQLite's model checks over SQLite's
// corpus, and isolation: building the D1 profile leaves SQLite's default scripts byte-identical.
// `grammarConformance` stays SQLite's: D1 reuses SQLite's grammar object.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { captureIsolation, modelConformance, replayConformance } from "@uncutsql/conformance";
import {
  encodeMigration,
  fromDatabaseSchema,
  lowerMigration,
  sqliteLowering,
  sqliteLoweringProfile,
} from "@uncutsql/sqlite";
import { differences, equivalences, schemas } from "@uncutsql/sqlite/conformance";

import { migrate } from "./workflow.ts";
import type { Lowering } from "./workflow.ts";

const describe = <A, E>(effect: Effect.Effect<A, E>): string => {
  const result = Effect.runSync(Effect.result(effect));
  return Result.isSuccess(result) ? String(result.success) : `rejected: ${String(result.failure)}`;
};

/**
 * SQLite's migration corpus: each schema fixture created from empty, dropped behind a drop guard,
 * and migrated to the next fixture, under a lowering.
 */
const scripts = <E>(lowering: Lowering<E>): ReadonlyMap<string, string> =>
  new Map(
    schemas.flatMap((fixture, index) => {
      const next = schemas[(index + 1) % schemas.length]!;
      return [
        [`create ${fixture.file}`, describe(migrate(lowering, "", fixture.text))],
        [`drop ${fixture.file}`, describe(migrate(lowering, fixture.text, "", { guarded: true }))],
        [`${fixture.file} -> ${next.file}`, describe(migrate(lowering, fixture.text, next.text))],
      ] as const;
    }),
  );

// Taken before `@uncutsql/d1` is loaded, so before the D1 profile is built in this process.
const isolation = captureIsolation({
  corpus: () => scripts({ encodeMigration, lowerMigration }),
  sharedState: () => ({ ...sqliteLoweringProfile }),
});

const d1 = await import("@uncutsql/d1");

modelConformance("D1", { dialect: d1.dialect, fromDatabaseSchema, schemas });

test("D1: language service AST matches dialect parsing", () => {
  const fixtures = [
    ...schemas,
    ...[...equivalences, ...differences].flatMap(({ a, b, name }) => [
      { file: `${name}.a.sql`, text: a },
      { file: `${name}.b.sql`, text: b },
    ]),
  ];
  for (const { file, text } of fixtures) {
    const parsed = Effect.runSync(Effect.result(d1.dialect.parse(text)));
    const analysis = d1.languageService.analyze(text);
    if (Result.isSuccess(parsed)) {
      assert.deepStrictEqual(analysis.ast, parsed.success, file);
    } else {
      assert.ok(!Object.hasOwn(analysis, "ast"), file);
    }
  }

  const invalid = "CREATE TABLE t (";
  assert.ok(Result.isFailure(Effect.runSync(Effect.result(d1.dialect.parse(invalid)))));
  assert.ok(!Object.hasOwn(d1.languageService.analyze(invalid), "ast"));

  const outOfOrder = "DROP TABLE t; CREATE TABLE t (a);";
  const analysis = d1.languageService.analyze(outOfOrder);
  assert.ok(analysis.diagnostics.length > 0);
  assert.deepStrictEqual(analysis.ast, Effect.runSync(d1.dialect.parse(outOfOrder)));
});

/** Fixtures the static replay cannot read yet, with the slice of ADR 0036 expected to fix each. */
const notReplayableYet: Readonly<Record<string, string>> = {};

replayConformance(
  "D1",
  { dialect: d1.dialect, differences, equivalences, fromDatabaseSchema, schemas },
  notReplayableYet,
);

test("D1: building and using the D1 profile leaves SQLite's default scripts byte-identical", () => {
  const d1Scripts = scripts(d1);
  // The D1 scripts differ: no envelope, so the corpus checks something.
  assert.ok([...d1Scripts].some(([key, script]) => script !== isolation.corpus.get(key)));
  for (const lowering of [{ encodeMigration, lowerMigration }, sqliteLowering()]) {
    const outputs = scripts(lowering);
    assert.deepEqual([...outputs.keys()], [...isolation.corpus.keys()]);
    for (const [key, output] of isolation.corpus) {
      assert.equal(outputs.get(key), output, key);
    }
  }
  isolation.assertUnchanged();
  assert.ok(isolation.corpus.size >= 27, `corpus size ${isolation.corpus.size}`);
  assert.ok(
    [...isolation.corpus.values()].filter((script) => script.includes("BEGIN")).length >= 10,
  );
});

test("D1: scripts of the corpus have no envelope, temp scratch table or INSERT OR ROLLBACK", () => {
  for (const [key, script] of scripts(d1)) {
    assert.doesNotMatch(script, /^(BEGIN|COMMIT|PRAGMA foreign_keys)/m, key);
    assert.doesNotMatch(script, /CREATE TABLE "?temp"?\.|INSERT OR ROLLBACK/, key);
  }
});
