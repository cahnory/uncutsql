import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  diffDatabases,
  hashMigrationPair,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type {
  DatabaseExternals,
  DatabaseMigration,
  DatabaseSchema,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";

import type { DialectUnderTest, SchemaFixture } from "./model.ts";

/** How the native checks reach a fresh, empty target of the executor. */
export interface NativeTargets {
  /** `false`, or the reason every native check is skipped. Never an empty string. */
  readonly skip: string | false;
  /** Runs `body` with a fresh, empty target, released afterward. */
  readonly withTarget: <A>(body: (target: string) => Promise<A>) => Promise<A>;
}

/** A dialect with the executor of its driver and the targets that executor reaches. */
export type MigrationUnderTest<Ast, Plan = unknown, E extends Error = Error> = DialectUnderTest<
  Ast,
  Plan
> & {
  readonly executor: MigrationExecutor<E>;
  readonly targets: NativeTargets;
};

/** Registers one `node:test` test; the self-tests pass a recorder. */
export type Register = (
  name: string,
  options: { readonly skip: string | false },
  body: () => Promise<void>,
) => void;

const noRollback = "executor has no rollback";

/** A test migration with up SQL and either down SQL or a reason rollback is unavailable. */
export interface MigrationSourceInput {
  readonly baselineCheckpoint?: string;
  readonly down: string | { readonly reason: string };
  readonly downExternals?: DatabaseExternals;
  readonly externals?: DatabaseExternals;
  readonly id: number;
  readonly up: string;
}

/** Builds a checksummed migration pair for a driver test. */
export const migrationSource = (input: MigrationSourceInput): MigrationSource => {
  const { baselineCheckpoint, down, downExternals, externals, id, up } = input;
  const sourceDown: MigrationSource["down"] =
    typeof down === "string"
      ? { sql: down, ...(downExternals === undefined ? {} : { externals: downExternals }) }
      : { reason: down.reason, text: `-- uncutsql-down unavailable: ${down.reason}\n` };
  return {
    ...(baselineCheckpoint === undefined ? {} : { baselineCheckpoint }),
    down: sourceDown,
    ...(externals === undefined ? {} : { externals }),
    id,
    sha256: hashMigrationPair(up, "sql" in sourceDown ? sourceDown.sql : sourceDown.text),
    sql: up,
  };
};

/** Fails with the stage and the changed objects when the live model differs from `expected`. */
const verifyWith =
  (stages: string[]) =>
  (actual: DatabaseSchema, expected: DatabaseSchema, stage: "applied" | "desired") =>
    Effect.flatMap(diffDatabases(expected, actual), (diff) => {
      stages.push(stage);
      return diff.changes.length
        ? Effect.fail(
            new Error(
              `live model differs from the ${stage} model: ${diff.changes.map((change) => change._tag).join(", ")}`,
            ),
          )
        : Effect.void;
    });

/** The script of a planned migration, lowered and encoded by the dialect as the CLI does. */
const script = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): Effect.Effect<string, Error> =>
  Effect.flatMap(subject.dialect.lowerMigration(migration, before, after), (plan) =>
    subject.dialect.encodeMigration(plan),
  );

const source = (id: number, sql: string, down: string): MigrationSource =>
  migrationSource({ down, id, up: sql });

/** Files 1 (baseline → fixture) and 2 (fixture → baseline, every removal answered `drop`). */
export const migrationFiles = <Ast, Plan>(
  subject: DialectUnderTest<Ast, Plan>,
  fixture: SchemaFixture,
): Effect.Effect<
  {
    readonly baseline: DatabaseSchema;
    readonly files: readonly [MigrationSource, MigrationSource];
    readonly model: DatabaseSchema;
  },
  Error
> =>
  Effect.gen(function* () {
    const { dialect } = subject;
    const baseline = dialect.emptyDatabaseSchema ?? { tables: [] };
    const model = yield* dialect.toDatabaseSchema(yield* dialect.parse(fixture.text));
    const up = yield* script(
      subject,
      planDatabaseMigration(yield* diffDatabases(baseline, model)),
      baseline,
      model,
    );
    const pending = yield* prepareMigrationDecisions(model, baseline, dialect.typeChange);
    const answers = {
      ...pending,
      decisions: pending.decisions.map((decision) => ({
        ...decision,
        resolution: { action: "drop" as const },
      })),
    };
    const resolved = yield* resolveMigrationDecisions(model, baseline, answers, dialect.typeChange);
    const teardown = yield* script(subject, planDatabaseMigration(resolved.diff), model, baseline);
    // Rolling back the teardown recreates the fixture: the same transition as file 1.
    return { baseline, files: [source(1, up, teardown), source(2, teardown, up)], model };
  });

const run = <A>(effect: Effect.Effect<A, Error>): Promise<A> => Effect.runPromise(effect);

/** Up, teardown and re-apply on `target`, then rollback when the executor has it. */
export const checkMigrations = async <Ast, Plan, E extends Error>(
  subject: MigrationUnderTest<Ast, Plan, E>,
  fixture: SchemaFixture,
  target: string,
): Promise<void> => {
  const { executor } = subject;
  const { baseline, files, model } = await run(migrationFiles(subject, fixture));
  const [first, second] = files;
  const stages: string[] = [];
  const verify = verifyWith(stages);
  const verified = (label: string) => {
    assert.ok(stages.includes("desired"), `${fixture.file}: ${label} verified no desired model`);
    stages.length = 0;
  };

  assert.ok("sql" in first.down);
  const altered = { ...first, down: { ...first.down, sql: first.down.sql + "\n" } };
  await assert.rejects(
    run(executor.apply(target, [altered], model, verify)),
    `${fixture.file}: apply accepted an altered down script`,
  );
  assert.deepEqual(await run(executor.checkpoint(target)), { id: 0, sha256: null });
  assert.deepEqual(stages, []);

  const up = await run(executor.apply(target, [first], model, verify));
  assert.deepEqual(up.appliedIds, [1], `${fixture.file}: up applied`);
  verified("up");
  const checkpoint = await run(executor.checkpoint(target));
  assert.deepEqual(checkpoint, { id: 1, sha256: first.sha256 }, `${fixture.file}: checkpoint 1`);
  if (executor.rollback) {
    await assert.rejects(
      run(executor.rollback(target, [altered], baseline, verify, checkpoint)),
      `${fixture.file}: rollback accepted an altered down script`,
    );
    assert.deepEqual(await run(executor.checkpoint(target)), checkpoint);
    assert.deepEqual(stages, []);
  }

  const down = await run(executor.apply(target, [second], baseline, verify, checkpoint));
  assert.deepEqual(down.appliedIds, [2], `${fixture.file}: teardown applied`);
  verified("teardown");

  const again = await run(executor.apply(target, files, baseline, verify));
  assert.deepEqual(again.appliedIds, [], `${fixture.file}: re-apply executed a file`);
  assert.equal(again.lastAppliedId, 2, `${fixture.file}: re-apply last applied ID`);
  stages.length = 0;

  if (executor.rollback) {
    const tip = await run(executor.checkpoint(target));
    assert.deepEqual(tip, { id: 2, sha256: second.sha256 }, `${fixture.file}: checkpoint 2`);
    const back = await run(executor.rollback(target, [second], model, verify, tip));
    assert.equal(back.lastAppliedId, 1, `${fixture.file}: rollback last applied ID`);
    // Rollback verifies against the snapshot recorded by file 1, not against `desired`.
    assert.ok(stages.length > 0, `${fixture.file}: rollback verified no model`);
    stages.length = 0;
    const restored = await run(executor.checkpoint(target));
    assert.deepEqual(restored, { id: 1, sha256: first.sha256 }, `${fixture.file}: rolled back`);
    // A no-op apply verifies the live model against the fixture's.
    const live = await run(executor.apply(target, [first], model, verify));
    assert.deepEqual(live.appliedIds, [], `${fixture.file}: after rollback, file 1 is applied`);
    verified("rollback");
  }
};

/** `migrationConformance` with an explicit test registrar. */
export const registerMigrationConformance = <Ast, Plan, E extends Error>(
  name: string,
  subject: MigrationUnderTest<Ast, Plan, E>,
  register: Register,
): void => {
  const { executor, targets } = subject;
  if (targets.skip === "") {
    throw new Error(`${name}: NativeTargets.skip is an empty string; give the skip reason`);
  }
  register(`${name}: the executor's dialect is the dialect's name`, { skip: false }, async () => {
    assert.equal(executor.dialect, subject.dialect.name);
  });
  for (const fixture of subject.schemas) {
    register(
      `${name}: ${fixture.file} migrates up, tears down and re-applies through the executor`,
      { skip: targets.skip },
      () => targets.withTarget((target) => checkMigrations(subject, fixture, target)),
    );
    if (!executor.rollback) {
      register(
        `${name}: ${fixture.file} rolls back the teardown`,
        { skip: targets.skip || noRollback },
        async () => {},
      );
    }
  }
};

/**
 * Registers the native migration checks of a dialect and its driver's executor: one test that
 * `executor.dialect` equals `dialect.name`, then per schema fixture one test on a fresh target
 * (up, checkpoint, teardown, re-apply and, when the executor has it, rollback). Without
 * `rollback`, a skipped test per fixture records it. A `skip` reason skips every native test.
 */
export const migrationConformance = <Ast, Plan, E extends Error>(
  name: string,
  subject: MigrationUnderTest<Ast, Plan, E>,
): void => {
  registerMigrationConformance(name, subject, (title, options, body) => {
    test(title, options, body);
  });
};
