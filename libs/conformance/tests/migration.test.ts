// Self-tests of the native migration checks on a synthetic dialect and an in-memory executor.
// The executor reads the model produced by the selected script directly from its JSON.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { continuesRun, hashMigrationPair, migrationRun, nextMigration } from "@uncutsql/core";
import type {
  DatabaseSchema,
  DatabaseTable,
  ExecutionResult,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";

import { migrationConformance, migrationSource } from "../src/index.ts";
import type { MigrationUnderTest, NativeTargets, SchemaFixture } from "../src/index.ts";
import { migrationFiles, registerMigrationConformance } from "../src/migration.ts";
import type { Register } from "../src/migration.ts";

type Ast = readonly { readonly columns: readonly string[]; readonly name: string }[];

const parse = (text: string): Effect.Effect<Ast, Error> =>
  Effect.try({
    catch: () => new Error(`cannot parse ${text}`),
    try: () =>
      text
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
        .map((part) => {
          const match = /^(\w+)\((\w+(?:,\w+)*)\)$/.exec(part);
          if (!match) {
            throw new Error(part);
          }
          return { columns: (match[2] ?? "").split(","), name: match[1] ?? "" };
        }),
  });

const table = (name: string, columns: readonly string[]): DatabaseTable => ({
  columns: columns.map((column) => ({
    constraints: [],
    dataType: null,
    key: column,
    name: column,
  })),
  constraints: [],
  identity: { name },
  name,
  options: {},
});

const schemas: readonly SchemaFixture[] = [
  { file: "one.sql", text: "t(a,b)" },
  { file: "two.sql", text: "t(a);u(b,c)" },
];

interface Target {
  history: MigrationCheckpoint[];
  model: DatabaseSchema;
}

const execute = (sql: string): DatabaseSchema => JSON.parse(sql) as DatabaseSchema;

const fakeExecutor = (targets: Map<string, Target>): MigrationExecutor => {
  const state = (target: string) => {
    const found = targets.get(target);
    assert.ok(found, `unknown target ${target}`);
    return found;
  };
  const tipOf = (current: Target): MigrationCheckpoint =>
    current.history.at(-1) ?? { id: 0, sha256: null };
  const runOf = (
    direction: "up" | "down",
    migrations: readonly MigrationSource[],
    checkpoint: MigrationCheckpoint | undefined,
    current: Target,
  ) => {
    const run = migrationRun(direction, migrations, checkpoint);
    assert.ok(run, "invalid migration run");
    assert.ok(continuesRun(run, migrations, checkpoint, tipOf(current)), "history diverged");
    return run;
  };
  return {
    apply: (target, migrations, desired, verifySchema, checkpoint) =>
      Effect.gen(function* () {
        const current = state(target);
        const run = runOf("up", migrations, checkpoint, current);
        const appliedIds: number[] = [];
        for (
          let next = nextMigration(run, migrations, tipOf(current).id);
          next;
          next = nextMigration(run, migrations, tipOf(current).id)
        ) {
          current.model = execute(next.sql);
          current.history.push({ id: next.id, sha256: next.sha256 });
          appliedIds.push(next.id);
        }
        yield* verifySchema(current.model, desired, "desired");
        return { appliedIds, lastAppliedId: tipOf(current).id } satisfies ExecutionResult;
      }),
    checkpoint: (target) => Effect.sync(() => tipOf(state(target))),
    dialect: "synthetic",
    rollback: (target, migrations, desired, verifySchema, checkpoint) =>
      Effect.gen(function* () {
        const current = state(target);
        runOf("down", migrations, checkpoint, current);
        const [file] = migrations;
        assert.ok(file && "sql" in file.down, "no down SQL");
        current.model = execute(file.down.sql);
        current.history.pop();
        yield* verifySchema(current.model, desired, "desired");
        return {
          appliedIds: [],
          lastAppliedId: tipOf(current).id,
          rolledBackId: file.id,
        } satisfies ExecutionResult;
      }),
  };
};

const memoryTargets = (targets: Map<string, Target>, skip: string | false = false) =>
  ({
    skip,
    withTarget: async (body) => {
      const name = `target-${targets.size + 1}`;
      targets.set(name, { history: [], model: { tables: [] } });
      try {
        return await body(name);
      } finally {
        targets.delete(name);
      }
    },
  }) satisfies NativeTargets;

const subject = (
  overrides: Partial<Pick<MigrationUnderTest<Ast, string>, "executor" | "targets">> = {},
): MigrationUnderTest<Ast, string> => {
  const targets = new Map<string, Target>();
  return {
    dialect: {
      encodeMigration: (plan) => Effect.succeed(plan),
      format: (ast) =>
        Effect.succeed(ast.map((item) => `${item.name}(${item.columns.join(",")})`).join(";")),
      lowerMigration: (_migration, _before, after) => Effect.succeed(JSON.stringify(after)),
      name: "synthetic",
      parse,
      toDatabaseSchema: (ast) =>
        Effect.succeed({ tables: ast.map((item) => table(item.name, item.columns)) }),
    },
    executor: fakeExecutor(targets),
    fromDatabaseSchema: (model) =>
      Effect.succeed(
        model.tables.map((item) => ({
          columns: item.columns.map((column) => column.name),
          name: item.name,
        })),
      ),
    schemas,
    targets: memoryTargets(targets),
    ...overrides,
  };
};

interface Registered {
  readonly body: () => Promise<void>;
  readonly name: string;
  readonly skip: string | false;
}

const record = (tested: MigrationUnderTest<Ast, string>): readonly Registered[] => {
  const registered: Registered[] = [];
  const register: Register = (name, options, body) => {
    registered.push({ body, name, skip: options.skip });
  };
  registerMigrationConformance("synthetic", tested, register);
  return registered;
};

migrationConformance("synthetic", subject());

test("both migrations pair the verbatim encoded up SQL with the reverse script", async () => {
  const tested = subject();
  const [fixture] = tested.schemas;
  assert.ok(fixture);
  const { baseline, files, model } = await Effect.runPromise(migrationFiles(tested, fixture));
  const [first, second] = files;
  assert.equal(first.sql, JSON.stringify(model));
  assert.equal(second.sql, JSON.stringify(baseline));
  assert.deepEqual(first.down, { sql: second.sql });
  assert.deepEqual(second.down, { sql: first.sql });
  assert.equal(first.sha256, hashMigrationPair(first.sql, second.sql));
  assert.equal(second.sha256, hashMigrationPair(second.sql, first.sql));
});

test("migrationSource includes the complete unavailable text in the checksum", () => {
  const up = "CREATE TABLE t (a);\n";
  const reason = "The change cannot be reversed.";
  const text = `-- uncutsql-down unavailable: ${reason}\n`;
  const source = migrationSource({ down: { reason }, id: 1, up });
  assert.deepEqual(source.down, { reason, text });
  assert.equal(source.sha256, hashMigrationPair(up, text));
});

test("an executor whose dialect string differs from the dialect's name fails", async () => {
  const base = subject();
  const [first] = record({ ...base, executor: { ...base.executor, dialect: "other" } });
  assert.ok(first);
  assert.equal(first.skip, false);
  await assert.rejects(first.body(), /other/);
});

test("an executor without rollback registers a skipped rollback test per fixture", async () => {
  const base = subject();
  const { rollback: _, ...executor } = base.executor;
  const registered = record({ ...base, executor });
  const skipped = registered.filter((item) => item.skip !== false);
  assert.deepEqual(
    skipped.map((item) => [item.name, item.skip]),
    schemas.map((fixture) => [
      `synthetic: ${fixture.file} rolls back the teardown`,
      "executor has no rollback",
    ]),
  );
  for (const item of registered) {
    if (item.skip === false) {
      await item.body();
    }
  }
});

test("an empty skip string fails at registration", () => {
  const base = subject();
  const tested = { ...base, targets: { ...base.targets, skip: "" } };
  assert.throws(() => record(tested), /skip is an empty string/);
  assert.throws(() => migrationConformance("synthetic", tested), /skip is an empty string/);
});

test("a skip reason skips every native check, not the dialect check", () => {
  const base = subject();
  const reason = "native server disabled";
  const registered = record({ ...base, targets: { ...base.targets, skip: reason } });
  assert.deepEqual(
    registered.map((item) => item.skip),
    [false, ...schemas.map(() => reason)],
  );
});

test("an executor that never verifies the desired model fails", async () => {
  const base = subject();
  const executor: MigrationExecutor = {
    ...base.executor,
    apply: (target, migrations, desired, _verify, checkpoint) =>
      base.executor.apply(target, migrations, desired, () => Effect.void, checkpoint),
  };
  const [, native] = record({ ...base, executor });
  assert.ok(native);
  await assert.rejects(native.body(), /one\.sql: up verified no desired model/);
});

test("a teardown that leaves a table fails the desired-model verification", async () => {
  const base = subject();
  const tested: MigrationUnderTest<Ast, string> = {
    ...base,
    dialect: {
      ...base.dialect,
      lowerMigration: (_migration, before, after) =>
        Effect.succeed(JSON.stringify(after.tables.length ? after : before)),
    },
  };
  const [, native] = record(tested);
  assert.ok(native);
  await assert.rejects(native.body(), /differs from the desired model: TableAdded/);
});
