import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";

import {
  changedExternals,
  decodeDatabaseSchema,
  diffDatabases,
  functionLabel,
  generatedColumns,
  hashMigrationPair,
  prepareMigrationDecisions,
  tableKey,
} from "@uncutsql/core";
import type {
  CostLine,
  DatabaseMigration,
  DatabaseSchema,
  Dialect,
  ExternalChange,
  MigratedSubject,
  MigrationDecision,
} from "@uncutsql/core";

import { authoredPairStatements, collectFlows, collectPairFlows } from "./data-tables.ts";
import { hasCode, tryFileSystem } from "./file-system.ts";
import { parentChain, validatePairWithQuestions } from "./finalize.ts";
import type { MigrationPairText } from "./finalize.ts";
import {
  decodeLock,
  GenerationError,
  readCompactedBaseline,
  readMigrationFile,
  schemaDigest,
} from "./lock.ts";
import type { SchemaLock } from "./lock.ts";
import {
  decisionsLine,
  draftNames,
  lineEntries,
  listMigrationPairs,
  pairNames,
  parseDown,
  upDecisionsJson,
} from "./migration-pair.ts";
import {
  checkPublicationStage,
  publishMigrationPairs,
  removeIfPresent as remove,
  writeNew,
} from "./publication.ts";
import { toDesiredSchema } from "./schema-input.ts";
import { renderEmptyDraft, renderMigrationFile } from "./workflow.ts";

const lockName = "uncutsql.lock.json";
const writerName = ".uncutsql-generation.lock";
const labelled = (label: string) =>
  Effect.mapError(
    (error: { readonly message: string }) =>
      new GenerationError({ message: `${label}: ${error.message}` }),
  );
const readOptional = (path: string) =>
  tryFileSystem(() => readFile(path, "utf8")).pipe(
    Effect.catchIf(hasCode("ENOENT"), () => Effect.succeed(undefined)),
    labelled(path),
  );

export const readMigrationLock = (directory: string, dialect?: string) => {
  const path = join(directory, lockName);
  return tryFileSystem(() => readFile(path, "utf8")).pipe(
    Effect.catchIf(hasCode("ENOENT"), (error) =>
      listMigrationPairs(directory).pipe(Effect.andThen(Effect.fail(error))),
    ),
    labelled(path),
    Effect.flatMap((source) => decodeLock(source, dialect)),
  );
};

export const checkMigrationFiles = (directory: string, lock?: SchemaLock) =>
  listMigrationPairs(directory, lock).pipe(
    Effect.asVoid,
    Effect.catchIf(
      (error) => !lock && hasCode("ENOENT")(error),
      () => Effect.void,
    ),
    labelled(directory),
  );

/** The dialect fields that the baseline needs; `emptyDatabaseSchema` is optional. */
interface BaselineDialect {
  readonly emptyDatabaseSchema?: unknown;
  readonly name: string;
}

export const readBaseline = (directory: string, dialect: BaselineDialect) =>
  Effect.gen(function* () {
    const path = join(directory, lockName);
    yield* checkPublicationStage(directory, { writerLockHeld: false }).pipe(labelled(directory));
    const source = yield* readOptional(path);
    if (source === undefined) {
      yield* checkMigrationFiles(directory);
      const database =
        dialect.emptyDatabaseSchema === undefined
          ? { tables: [] }
          : yield* decodeDatabaseSchema(dialect.emptyDatabaseSchema).pipe(
              Effect.mapError(
                (error) =>
                  new GenerationError({
                    message: `Dialect "${dialect.name}" has an invalid emptyDatabaseSchema: ${error.message}`,
                  }),
              ),
            );
      return { database, lastMigrationId: 0, lastMigrationSha256: undefined };
    }
    const lock = yield* decodeLock(source, dialect.name).pipe(
      Effect.mapError((error) => new GenerationError({ message: `${path}: ${error.message}` })),
    );
    yield* checkMigrationFiles(directory, lock);
    if (lock.baseline) {
      yield* readCompactedBaseline(directory, lock).pipe(labelled(directory));
      if (lock.baseline.id === lock.lastMigrationId) {
        return lock;
      }
    }
    yield* readMigrationFile(directory, pairNames(lock.lastMigrationId), lock).pipe(
      labelled(directory),
    );
    return lock;
  });

/** What the author carries in a draft (ADR 0047), by its source identity. */
export type MigratedChange = MigratedSubject & {
  readonly change: "recreated" | "removed" | "type change";
};

/** A migrated virtual table that the migration creates again under the same name. */
const isRecreated = (migration: DatabaseMigration, subject: MigratedSubject) =>
  "table" in subject &&
  migration.procedures.some(
    (step) =>
      step._tag === "ReplaceVirtualTable" &&
      tableKey(step.before.identity) === tableKey(subject.table),
  );

const migratedChanges = (migration: DatabaseMigration): MigratedChange[] => [
  ...(migration.migrations ?? []).map((subject) => ({
    ...subject,
    change: isRecreated(migration, subject) ? ("recreated" as const) : ("removed" as const),
  })),
  ...(migration.typeChanges ?? [])
    .filter((answer) => answer.migrate)
    .map(({ column, table }) => ({ change: "type change" as const, column, table })),
];

interface GenerationResult {
  readonly draftPaths?: readonly [string, string];
  readonly lockPath?: string;
  /** Present with `draftPaths`; empty when no `migrate` answer made the draft. */
  readonly migrated?: readonly MigratedChange[];
  readonly migrationPath?: string;
  /** Present with `migrationPath`: the cost preview of that up file. */
  readonly preview?: readonly CostLine[];
}

/** Asked before new or changed externals are written to the lock; `true` confirms them. */
export type ConfirmExternals<E = never, R = never> = (
  changes: readonly ExternalChange[],
) => Effect.Effect<boolean, E, R>;

/** `new table auth.users`, one external per line in messages. */
export const describeExternalChange = (item: ExternalChange) => {
  let name: string;
  if (item.kind === "function") {
    name = functionLabel(item.external);
  } else if (item.kind === "table" || item.kind === "enum") {
    const { catalog, name: local, schema } = item.external.identity;
    name = [catalog, schema, local].filter((part) => part !== undefined).join(".");
  } else {
    name = item.external.name;
  }
  const kind = item.kind === "foreignDataWrapper" ? "foreign data wrapper" : item.kind;
  return `${item.change} ${kind} ${name}`;
};

/**
 * ADR 0048 Decision 9: the statements of a generated pair whose data flows are not plumbing, as
 * `file: statement N`. Up is read from the parent to `after` with its decisions, down back with its
 * renames inverted. Empty for a dialect without `toDataFlow`.
 */
const authoredStatements = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  parent: Parameters<typeof parentChain>[1],
  pair: MigrationPairText,
  after: DatabaseSchema,
  decisions: readonly MigrationDecision[],
) =>
  Effect.gen(function* () {
    const chain = yield* parentChain(directory, parent);
    const down = yield* Effect.fromResult(parseDown(pair.down)).pipe(
      Effect.mapError(
        (message) => new GenerationError({ message: `${pair.downPath}: ${message}` }),
      ),
    );
    const flows = yield* collectPairFlows(
      dialect,
      chain,
      {
        down: "sql" in down ? { path: pair.downPath, sql: pair.down } : undefined,
        up: { path: pair.upPath, sql: pair.up },
      },
      // As validation replays it: the externals of the generated schema.
      after.externals,
    );
    if (!flows) {
      return [];
    }
    const authored = authoredPairStatements(flows, {
      after,
      before: parent.database,
      decisions,
      downAnswers: lineEntries("sql" in down ? down.decisions : undefined),
      typeChange: dialect.typeChange,
    });
    return (["up", "down"] as const).flatMap((file) =>
      authored[file].map(
        (statement) => `${file === "up" ? pair.upPath : pair.downPath}: statement ${statement + 1}`,
      ),
    );
  });

/**
 * Finalize holds no schema file, so a draft records the replayed target, in the chain header's
 * digest and the decisions line's `after`. A replay spells out what a schema file may leave
 * implicit (PostgreSQL constraint names, a key's `NOT NULL`).
 */
export const recordReplayedTarget = (
  up: string,
  target: DatabaseSchema,
  /** Replaces the decisions line's `before` too, for a draft rendered from another form of it. */
  before?: DatabaseSchema,
) => {
  const lines = up.split("\n");
  lines[0] = lines[0]!.replace(/[a-f0-9]{64}$/, schemaDigest(target));
  const json = upDecisionsJson(up);
  if (json !== undefined) {
    lines[1] = decisionsLine({
      ...JSON.parse(json),
      ...(before && { before }),
      after: target,
    }).trimEnd();
  }
  return lines.join("\n");
};

/**
 * Application-owned generation; no database is opened and no SQL is executed. A migration whose
 * lock gets a new or changed external is written only when `confirmExternals` returns `true`.
 */
export const generateMigration = <Ast, Plan, E extends Error, R, E2 = never, R2 = never>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  decisions?: unknown,
  managedSchemas?: readonly string[],
  confirmExternals?: ConfirmExternals<E2, R2>,
  /**
   * Write `draft.up.sql` and `draft.down.sql` instead of publishing (ADR 0045 Decision 2). A
   * `migrate` answer does so too.
   */
  draft = false,
) =>
  Effect.gen(function* () {
    const after = yield* toDesiredSchema(dialect, ast, managedSchemas);
    yield* decodeDatabaseSchema(after).pipe(
      Effect.mapError((error) => new GenerationError({ message: error.message })),
    );
    return yield* withMigrationDirectoryLock(
      directory,
      true,
      Effect.gen(function* () {
        const baseline = yield* readBaseline(directory, dialect);
        for (const name of [draftNames.up, draftNames.down]) {
          const path = join(directory, name);
          if ((yield* readOptional(path)) !== undefined) {
            return yield* Effect.fail(
              new GenerationError({
                message: `A draft exists (${path}): finalize or discard the draft first.`,
              }),
            );
          }
        }
        const diff = yield* diffDatabases(baseline.database, after);
        // Without a structural change, only a draft has something to write: data statements.
        const unchanged = !diff.changes.length;
        if (unchanged && draft && !dialect.supportsDataStatements) {
          return yield* Effect.fail(
            new GenerationError({
              message: `data statements are not supported yet for ${dialect.name}: a draft without a structural change has nothing to hold.`,
            }),
          );
        }
        if (unchanged && !draft && decisions === undefined) {
          return {} satisfies GenerationResult;
        }
        const id = baseline.lastMigrationId + 1;
        if (!Number.isSafeInteger(id)) {
          return yield* Effect.fail(
            new GenerationError({ message: "Migration ID range exhausted" }),
          );
        }
        const comparison = { after, before: baseline.database, diff };
        const parent = baseline.lastMigrationSha256 ?? "root";
        // Also validates the supplied decisions, whatever the diff holds.
        const file = yield* renderMigrationFile(dialect, comparison, parent, decisions);
        const migrated = migratedChanges(file.procedures);
        if (migrated.length && !dialect.supportsDataStatements) {
          return yield* Effect.fail(
            new GenerationError({
              message: `data statements are not supported yet for ${dialect.name}: answer the question another way`,
            }),
          );
        }
        const drafting = draft || migrated.length > 0;
        let rendered: { readonly down: string; readonly up: string } = file;
        if (unchanged) {
          if (!draft) {
            return {} satisfies GenerationResult;
          }
          rendered = yield* renderEmptyDraft(dialect, comparison, parent);
        } else if (!rendered.up.trim()) {
          return yield* Effect.fail(
            new GenerationError({
              message: "The dialect returned empty SQL for a nonempty schema diff",
            }),
          );
        }
        // One definition of a valid migration, shared with finalize: a failure here is a bug of
        // the generator, not of the user's input.
        const names = drafting ? draftNames : pairNames(id);
        const upPath = join(directory, names.up);
        const downPath = join(directory, names.down);
        const { preview, questions, target } = yield* validatePairWithQuestions(
          dialect,
          directory,
          baseline,
          { down: rendered.down, downPath, up: rendered.up, upPath },
          after,
          // A draft fails the data flow checks until it is filled.
          !drafting,
        ).pipe(
          Effect.mapError(
            (error) =>
              new GenerationError({
                message: `Generator bug: the migration it produced does not pass validation, nothing was written. Please report it.\n${error.message}`,
              }),
          ),
        );
        // The same derivation finalize runs: generated SQL writes no data, so it asks nothing.
        if (questions.decisions.length) {
          return yield* Effect.fail(
            new GenerationError({
              message: `Generator bug: the migration it produced raises finalize questions, nothing was written. Please report it.\n${questions.decisions.map((item) => `  ${item.question}`).join("\n")}`,
            }),
          );
        }
        // Without a `migrate` answer the generator only moves data as the schema change calls for.
        if (!migrated.length) {
          const authored = yield* authoredStatements(
            dialect,
            directory,
            baseline,
            { down: rendered.down, downPath, up: rendered.up, upPath },
            after,
            file.decisions,
          );
          if (authored.length) {
            return yield* Effect.fail(
              new GenerationError({
                message: `Generator bug: the migration it produced holds authored data flows, nothing was written. Please report it.\n${authored.map((item) => `  ${item}`).join("\n")}`,
              }),
            );
          }
        }
        // The lock's externals are confirmed; asked under the writer lock, against this baseline.
        const externals = changedExternals(baseline.database.externals, after.externals);
        if (drafting) {
          if (externals.length) {
            return yield* Effect.fail(
              new GenerationError({
                message: [
                  "A draft cannot add or change externals:",
                  ...externals.map((item) => `  ${describeExternalChange(item)}`),
                  "Generate that change without --draft first, with --confirm-externals, then generate the draft.",
                ].join("\n"),
              }),
            );
          }
          const draftUp = recordReplayedTarget(rendered.up, target);
          yield* writeNew(upPath, draftUp).pipe(
            Effect.andThen(
              writeNew(downPath, rendered.down).pipe(
                Effect.catch((error) => remove(upPath).pipe(Effect.andThen(Effect.fail(error)))),
              ),
            ),
            labelled(directory),
          );
          return { draftPaths: [upPath, downPath], migrated } satisfies GenerationResult;
        }
        if (externals.length && !(confirmExternals && (yield* confirmExternals(externals)))) {
          return yield* Effect.fail(
            new GenerationError({
              message: [
                "New or changed externals need confirmation before they are written to the lock:",
                ...externals.map((item) => `  ${describeExternalChange(item)}`),
                "Check that they match the database, then run generate with --confirm-externals.",
              ].join("\n"),
            }),
          );
        }
        const lock: SchemaLock = {
          ...("baseline" in baseline && { baseline: baseline.baseline }),
          database: after,
          dialect: dialect.name,
          formatVersion: 3,
          lastMigrationId: id,
          lastMigrationSha256: hashMigrationPair(rendered.up, rendered.down),
        };
        // Complete publication/cleanup before releasing the writer lock on interruption.
        yield* Effect.uninterruptible(
          publishMigrationPairs(directory, {
            lock: JSON.stringify(lock, null, 2) + "\n",
            mode: "generate",
            pair: { down: rendered.down, id, up: rendered.up },
          }).pipe(labelled(directory)),
        );
        return {
          lockPath: join(directory, lockName),
          migrationPath: join(directory, pairNames(id).up),
          preview,
        } satisfies GenerationResult;
      }),
    );
  });

/** Consumers share the same file lock while reading or publishing a generation snapshot. */
export const withMigrationDirectoryLock = <A, E, R>(
  directory: string,
  create: boolean,
  use: Effect.Effect<A, E, R>,
) => {
  const writerPath = join(directory, writerName);
  return Effect.acquireUseRelease(
    Effect.gen(function* () {
      if (create) {
        yield* tryFileSystem(() => mkdir(directory, { recursive: true }));
      }
      return yield* tryFileSystem(() => open(writerPath, "wx")).pipe(
        Effect.catchIf(hasCode("EEXIST"), () =>
          checkPublicationStage(directory, { writerLockHeld: false }).pipe(
            Effect.andThen(
              Effect.fail(
                new GenerationError({
                  message:
                    "Another command is reading or generating migrations, or was interrupted. Inspect the output and remove this writer lock only when no command is using the directory.",
                }),
              ),
            ),
          ),
        ),
      );
    }).pipe(labelled(writerPath)),
    () =>
      checkPublicationStage(directory, { writerLockHeld: true }).pipe(
        labelled(directory),
        Effect.andThen(use),
      ),
    (handle) =>
      tryFileSystem(() => handle.close()).pipe(
        Effect.onExit(() => remove(writerPath)),
        labelled(writerPath),
      ),
  );
};

/**
 * The parent's generated columns, for the drop-column questions to name those reading the column
 * (ADR 0047 Decision 5). Undefined, without replaying, when no column can be removed.
 */
const parentGeneratedColumns = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  parent: Parameters<typeof parentChain>[1],
  after: DatabaseSchema,
) =>
  Effect.gen(function* () {
    if (!dialect.toDataFlow) {
      return undefined;
    }
    const { changes } = yield* diffDatabases(parent.database, after);
    // A removed table answered as a rename removes the columns its target does not have.
    const renamable = changes.some((change) => change._tag === "TableAdded");
    const removes = changes.some((change) =>
      "changes" in change
        ? change.changes.some((item) => item._tag === "ColumnRemoved")
        : renamable && change._tag === "TableRemoved",
    );
    if (!removes) {
      return undefined;
    }
    const chain = yield* parentChain(directory, parent);
    const flows = yield* collectFlows(dialect, chain, parent.database.externals);
    return flows && generatedColumns(flows);
  });

/** Prepare questions against the same locked baseline used by generation. */
export const reviewGeneratedDecisions = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  managedSchemas?: readonly string[],
) =>
  Effect.gen(function* () {
    const after = yield* toDesiredSchema(dialect, ast, managedSchemas);
    return yield* withMigrationDirectoryLock(
      directory,
      true,
      Effect.gen(function* () {
        const baseline = yield* readBaseline(directory, dialect);
        const generated = yield* parentGeneratedColumns(dialect, directory, baseline, after);
        const fresh = yield* prepareMigrationDecisions(
          baseline.database,
          after,
          dialect.typeChange,
          generated,
        );
        // Merging rebuilds the questions, so it needs the generated columns again.
        return { fresh, generated };
      }),
    );
  });

export const prepareGeneratedDecisions = <Ast, Plan, E extends Error, R>(
  ...input: Parameters<typeof reviewGeneratedDecisions<Ast, Plan, E, R>>
) => Effect.map(reviewGeneratedDecisions(...input), ({ fresh }) => fresh);

/** Read-only comparison against the saved migration baseline; never creates output. */
export const compareGeneratedSchema = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  managedSchemas?: readonly string[],
) =>
  Effect.gen(function* () {
    const after = yield* toDesiredSchema(dialect, ast, managedSchemas);
    const baseline = yield* readBaseline(directory, dialect);
    const diff = yield* diffDatabases(baseline.database, after);
    return { after, before: baseline.database, diff };
  });
