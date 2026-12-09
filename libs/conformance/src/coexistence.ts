import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import type { SchemaFixture } from "./model.ts";

/**
 * A dialect as the coexistence checks see it: the members of `DialectUnderTest` they call.
 * Methods are declared as methods so that subjects with different AST and plan types fit in
 * one record.
 */
export interface CoexistingDialect {
  readonly dialect: {
    format(ast: unknown): Effect.Effect<string, Error>;
    parse(source: string): Effect.Effect<unknown, Error>;
    toDatabaseSchema(ast: unknown): Effect.Effect<DatabaseSchema, Error>;
  };
  fromDatabaseSchema(model: DatabaseSchema): Effect.Effect<unknown, Error>;
  readonly schemas: readonly SchemaFixture[];
}

/**
 * The outputs of a dialect's schema corpus, keyed by `<file> format` (`format(parse(text))`),
 * `<file> model` (the model JSON) and `<file> restored` (`format(fromDatabaseSchema(model))`).
 */
export type Outputs = ReadonlyMap<string, string>;

// oxlint-disable-next-line workspace/no-throw -- test support: a node:test case fails only by throwing, so the effect's error fails the calling test
const run = <A>(effect: Effect.Effect<A, Error>): A => Effect.runSync(effect);

/** Computes the outputs of a subject's corpus now, one fixture at a time. */
export const snapshotOutputs = (subject: CoexistingDialect): Outputs => {
  const { dialect } = subject;
  const outputs = new Map<string, string>();
  for (const { file, text } of subject.schemas) {
    const ast = run(dialect.parse(text));
    outputs.set(`${file} format`, run(dialect.format(ast)));
    const model = run(dialect.toDatabaseSchema(ast));
    outputs.set(`${file} model`, JSON.stringify(model));
    outputs.set(`${file} restored`, run(dialect.format(run(subject.fromDatabaseSchema(model)))));
  }
  return outputs;
};

const assertSame = (name: string, actual: Outputs, expected: Outputs): void => {
  assert.deepEqual([...actual.keys()], [...expected.keys()], `${name}: the outputs are unchanged`);
  for (const [key, output] of expected) {
    assert.equal(actual.get(key), output, `${name}: ${key}`);
  }
};

/**
 * Runs every subject's corpus with each operation interleaved across subjects in `order`: per
 * fixture index, every subject parses, then every subject formats, derives its model, restores
 * an AST from it and formats that. Each output must equal the subject's snapshot byte for byte.
 */
export const checkInterleaved = (
  subjects: Readonly<Record<string, CoexistingDialect>>,
  snapshots: ReadonlyMap<string, Outputs>,
  order: readonly string[],
): void => {
  const expect = (name: string, key: string, output: string): void => {
    assert.equal(output, snapshots.get(name)?.get(key), `${name}: ${key}`);
  };
  const rounds = Math.max(0, ...order.map((name) => subjects[name]?.schemas.length ?? 0));
  for (let index = 0; index < rounds; index += 1) {
    const parsed = order.flatMap((name) => {
      const subject = subjects[name];
      const fixture = subject?.schemas[index];
      return subject && fixture
        ? [{ ast: run(subject.dialect.parse(fixture.text)), file: fixture.file, name, subject }]
        : [];
    });
    for (const { ast, file, name, subject } of parsed) {
      expect(name, `${file} format`, run(subject.dialect.format(ast)));
    }
    const models = parsed.map(({ ast, subject }) => run(subject.dialect.toDatabaseSchema(ast)));
    parsed.forEach(({ file, name }, at) => {
      expect(name, `${file} model`, JSON.stringify(models[at]));
    });
    const restored = parsed.map(({ subject }, at) =>
      run(subject.fromDatabaseSchema(models[at] as DatabaseSchema)),
    );
    parsed.forEach(({ file, name, subject }, at) => {
      expect(name, `${file} restored`, run(subject.dialect.format(restored[at])));
    });
  }
};

/**
 * Registers the coexistence checks of dialects loaded in one process (ADR 0008 Decision 3,
 * check 5). One test per subject snapshots its corpus outputs; when `baselines` has outputs
 * taken earlier for that subject (before other dialects were loaded), the snapshot must equal
 * them. Two tests then interleave every operation across subjects, in declaration order and in
 * reverse, and assert each output stays byte-identical to its snapshot.
 */
export const coexistence = (
  subjects: Readonly<Record<string, CoexistingDialect>>,
  baselines: Readonly<Record<string, Outputs>> = {},
): void => {
  const names = Object.keys(subjects);
  const snapshots = new Map<string, Outputs>();
  test("coexistence: at least two dialects, each with a schema corpus", () => {
    assert.ok(names.length >= 2, "at least two dialects coexist");
    for (const name of Object.keys(baselines)) {
      assert.ok(names.includes(name), `${name}: a baseline names a subject`);
    }
    for (const name of names) {
      assert.ok((subjects[name]?.schemas.length ?? 0) > 0, `${name}: no schema fixture`);
    }
  });
  for (const [name, subject] of Object.entries(subjects)) {
    test(`coexistence: ${name} outputs snapshot`, () => {
      const outputs = snapshotOutputs(subject);
      const baseline = baselines[name];
      if (baseline) {
        assertSame(name, outputs, baseline);
      }
      snapshots.set(name, outputs);
    });
  }
  for (const order of [names, names.toReversed()]) {
    test(`coexistence: interleaved ${order.join(", ")} outputs match the snapshots`, () => {
      for (const name of order) {
        assert.ok(snapshots.has(name), `${name}: snapshot taken`);
      }
      checkInterleaved(subjects, snapshots, order);
    });
  }
};
