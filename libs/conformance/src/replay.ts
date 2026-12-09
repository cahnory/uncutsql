import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { diffStructures } from "@uncutsql/core";
import type { DatabaseSchema } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import { migrationFiles } from "./migration.ts";
import type { Register } from "./migration.ts";
import type { DialectUnderTest, SchemaFixture } from "./model.ts";

/** Two whole scripts, from `<name>.a.sql` and `<name>.b.sql`. */
export interface ScriptPair {
  readonly a: string;
  readonly b: string;
  readonly name: string;
}

/** A dialect with its equivalence pairs (equal structures) and difference pairs. */
export type ReplayUnderTest<Ast, Plan = unknown> = DialectUnderTest<Ast, Plan> & {
  readonly differences?: readonly ScriptPair[];
  readonly equivalences?: readonly ScriptPair[];
};

/**
 * A replay that does not give the expected structure: a parse, `toDatabaseSchema` or equality
 * failure. Only these are expected of a fixture listed as not replayable yet.
 */
class ReplayFailure extends Error {
  override readonly name = "ReplayFailure";
}

const scriptFile = /^(.+)\.([ab])\.sql$/;

/** The pairs of a directory, sorted by name. Any other or unpaired `.sql` file fails. */
export const scriptPairs = (directoryUrl: URL): readonly ScriptPair[] => {
  const directory = fileURLToPath(directoryUrl);
  const files = readdirSync(directory).filter((file) => file.endsWith(".sql"));
  const present = new Set(files);
  const names = new Set<string>();
  for (const file of files) {
    const match = scriptFile.exec(file);
    const name = match?.[1];
    if (name === undefined) {
      assert.fail(`${join(directory, file)}: not named <name>.a.sql or <name>.b.sql`);
    }
    const other = `${name}.${match?.[2] === "a" ? "b" : "a"}.sql`;
    if (!present.has(other)) {
      assert.fail(`${join(directory, file)}: unpaired, ${other} is missing`);
    }
    names.add(name);
  }
  const read = (file: string) => readFileSync(join(directory, file), "utf8");
  return [...names]
    .toSorted(compareCodePoints)
    .map((name) => ({ a: read(`${name}.a.sql`), b: read(`${name}.b.sql`), name }));
};

const failureOf =
  (stage: string) =>
  (error: Error): ReplayFailure =>
    new ReplayFailure(`${stage}: ${error.message}`, { cause: error });

/** The structure of the documents, combined in order when there is more than one. */
const replay = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  documents: readonly string[],
  stage: string,
): Effect.Effect<DatabaseSchema, Error> => {
  const { dialect } = subject;
  return Effect.gen(function* () {
    const parts = yield* Effect.forEach(documents, (text) =>
      Effect.mapError(dialect.parse(text), failureOf(`${stage}: parse`)),
    );
    let ast = parts[0] as Ast;
    if (parts.length > 1) {
      if (!dialect.combineSchemas) {
        return yield* Effect.fail(
          new Error(`${stage}: dialect ${dialect.name} has no combineSchemas`),
        );
      }
      ast = dialect.combineSchemas(parts);
    }
    return yield* Effect.mapError(
      dialect.toDatabaseSchema(ast),
      failureOf(`${stage}: toDatabaseSchema`),
    );
  });
};

const compare = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  expected: DatabaseSchema,
  actual: DatabaseSchema,
  stage: string,
) =>
  Effect.mapError(
    diffStructures(subject.dialect, expected, actual),
    failureOf(`${stage}: comparison`),
  );

const requireEqual = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  expected: DatabaseSchema,
  actual: DatabaseSchema,
  stage: string,
): Effect.Effect<void, Error> =>
  Effect.flatMap(compare(subject, expected, actual, stage), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new ReplayFailure(
            `${stage}: structures differ: ${diff.changes.map((change) => change._tag).join(", ")}`,
          ),
        )
      : Effect.void,
  );

/**
 * Static replay of the fixture's generated migrations: the up file gives the fixture's model,
 * and the up file then the teardown file, as two documents, give the baseline.
 */
export const checkReplay = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  fixture: SchemaFixture,
): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { baseline, files, model } = yield* migrationFiles(subject, fixture);
      const [up, teardown] = files;
      const upStage = `${fixture.file}: up`;
      yield* requireEqual(subject, model, yield* replay(subject, [up.sql], upStage), upStage);
      const downStage = `${fixture.file}: up and teardown`;
      const replayed = yield* replay(subject, [up.sql, teardown.sql], downStage);
      yield* requireEqual(subject, baseline, replayed, downStage);
    }),
  );

const replayPair = <Ast, Plan>(subject: DialectUnderTest<Ast, Plan>, pair: ScriptPair) =>
  Effect.all([
    replay(subject, [pair.a], `${pair.name}.a.sql`),
    replay(subject, [pair.b], `${pair.name}.b.sql`),
  ]);

/** Both scripts replay to equal structures. */
export const checkEquivalence = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  pair: ScriptPair,
): Promise<void> =>
  Effect.runPromise(
    Effect.flatMap(replayPair(subject, pair), ([a, b]) => requireEqual(subject, a, b, pair.name)),
  );

/** Both scripts replay, to structures that differ. */
export const checkDifference = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  pair: ScriptPair,
): Promise<void> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const [a, b] = yield* replayPair(subject, pair);
      const diff = yield* compare(subject, a, b, pair.name);
      if (!diff.changes.length) {
        return yield* Effect.fail(new ReplayFailure(`${pair.name}: structures are equal`));
      }
    }),
  );

/** `replayConformance` with an explicit test registrar. */
export const registerReplayConformance = <Ast, Plan>(
  name: string,
  subject: ReplayUnderTest<Ast, Plan>,
  notReplayableYet: Readonly<Record<string, string>>,
  register: Register,
): void => {
  const fixtures: readonly (readonly [string, () => Promise<void>])[] = [
    ...subject.schemas.map(
      (fixture) => [fixture.file, () => checkReplay(subject, fixture)] as const,
    ),
    ...(subject.equivalences ?? []).map(
      (pair) => [`equivalence/${pair.name}`, () => checkEquivalence(subject, pair)] as const,
    ),
    ...(subject.differences ?? []).map(
      (pair) => [`difference/${pair.name}`, () => checkDifference(subject, pair)] as const,
    ),
  ];
  register(`${name}: every notReplayableYet entry names a fixture`, { skip: false }, async () => {
    const known = new Set(fixtures.map(([fixture]) => fixture));
    const stale = Object.keys(notReplayableYet).filter((key) => !known.has(key));
    if (stale.length) {
      assert.fail(`${name}: stale notReplayableYet entries: ${stale.join(", ")}`);
    }
  });
  for (const [fixture, check] of fixtures) {
    const slice = Object.hasOwn(notReplayableYet, fixture) ? notReplayableYet[fixture] : undefined;
    if (slice === undefined) {
      register(`${name}: ${fixture} replays statically`, { skip: false }, check);
      continue;
    }
    register(`${name}: ${fixture} is not replayable yet (${slice})`, { skip: false }, async () => {
      try {
        await check();
      } catch (error) {
        if (error instanceof ReplayFailure) {
          return;
        }
        // oxlint-disable-next-line workspace/no-throw -- test support: rethrows an unexpected failure so the node:test case fails with it
        throw error;
      }
      assert.fail(`${name}: ${fixture} passes; remove it from notReplayableYet`);
    });
  }
};

/**
 * Registers the static replay checks of a dialect: one test that every `notReplayableYet` key
 * names a fixture, then one test per schema fixture (`<file>`), equivalence pair
 * (`equivalence/<name>`) and difference pair (`difference/<name>`). A listed fixture must fail
 * to replay; any other must pass.
 */
export const replayConformance = <Ast, Plan>(
  name: string,
  subject: ReplayUnderTest<Ast, Plan>,
  notReplayableYet: Readonly<Record<string, string>>,
): void => {
  registerReplayConformance(name, subject, notReplayableYet, (title, options, body) => {
    test(title, options, body);
  });
};
