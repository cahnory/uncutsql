import { mkdir, open, readFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";

import {
  changedExternals,
  classifyFlows,
  decodeDatabaseSchema,
  diffDatabases,
  functionLabel,
  generatedColumns,
  hashMigrationPair,
  prepareMigrationDecisions,
} from "@uncutsql/core";
import type {
  DatabaseMigration,
  DatabaseSchema,
  Dialect,
  ExternalChange,
  MigrationDecision,
  TableIdentity,
} from "@uncutsql/core";

import { collectFlows, collectPairFlows } from "./data-tables.ts";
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
import { draftNames, listMigrationPairs, pairNames, parseDown } from "./migration-pair.ts";
import {
  checkPublicationStage,
  publishMigrationPairs,
  removeIfPresent as remove,
  writeNew,
} from "./publication.ts";
import { toDesiredSchema } from "./schema-input.ts";
import { renderEmptyDraft, renderMigrationFile } from "./workflow.ts";

export { writeNew } from "./publication.ts";

const lockName = "uncutsql.lock.json";
const writerName = ".uncutsql-generation.lock";
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const hasCode = (cause: unknown, code: string) =>
  cause !== null && typeof cause === "object" && "code" in cause && cause.code === code;
const io = <A>(label: string, operation: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new GenerationError({ message: `${label}: ${message(cause)}` }),
    try: operation,
  });
const readOptional = async (path: string) => {
  try {
    return await readFile(path, "utf8");
  } catch (cause) {
    if (hasCode(cause, "ENOENT")) {
      return undefined;
    }
    throw cause;
  }
};

export const readMigrationLock = (directory: string, dialect?: string) => {
  const path = join(directory, lockName);
  return io(path, async () => {
    try {
      return await readFile(path, "utf8");
    } catch (cause) {
      if (hasCode(cause, "ENOENT")) {
        await listMigrationPairs(directory);
      }
      throw cause;
    }
  }).pipe(Effect.flatMap((source) => decodeLock(source, dialect)));
};

export const checkMigrationFiles = (directory: string, lock?: SchemaLock) =>
  io(directory, async () => {
    try {
      await listMigrationPairs(directory, lock);
    } catch (cause) {
      if (lock || !hasCode(cause, "ENOENT")) {
        throw cause;
      }
    }
  });

/** The dialect fields that the baseline needs; `emptyDatabaseSchema` is optional. */
interface BaselineDialect {
  readonly emptyDatabaseSchema?: unknown;
  readonly name: string;
}

export const readBaseline = (directory: string, dialect: BaselineDialect) =>
  Effect.gen(function* () {
    const path = join(directory, lockName);
    yield* io(directory, () => checkPublicationStage(directory, { writerLockHeld: false }));
    const source = yield* io(path, () => readOptional(path));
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
      yield* io(directory, () => readCompactedBaseline(directory, lock));
      if (lock.baseline.id === lock.lastMigrationId) {
        return lock;
      }
    }
    yield* io(directory, () => readMigrationFile(directory, pairNames(lock.lastMigrationId), lock));
    return lock;
  });

/** What the author carries in a draft (ADR 0047), by its source identity and column name. */
export interface MigratedChange {
  readonly change: "removed" | "type change";
  /** Omitted for a removed table. */
  readonly column?: string;
  readonly table: TableIdentity;
}

const migratedChanges = (migration: DatabaseMigration): MigratedChange[] => [
  ...(migration.migrations ?? []).map((subject) => ({ ...subject, change: "removed" as const })),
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
}

/** Asked before new or changed externals are written to the lock; `true` confirms them. */
export type ConfirmExternals<E = never, R = never> = (
  changes: readonly ExternalChange[],
) => Effect.Effect<boolean, E, R>;

/** `new table auth.users`, one external per line in messages. */
export const describeExternalChange = (item: ExternalChange) => {
  let name: string;
  if (item.kind === "extension") {
    name = item.external.name;
  } else if (item.kind === "function") {
    name = functionLabel(item.external);
  } else {
    const { catalog, name: local, schema } = item.external.identity;
    name = [catalog, schema, local].filter((part) => part !== undefined).join(".");
  }
  return `${item.change} ${item.kind} ${name}`;
};

/**
 * The decisions a generated down is classified with: up's table and column renames, inverted. Type
 * changes are not carried, and classification reads no enum decision.
 */
const invertedRenames = (decisions: readonly MigrationDecision[]): readonly MigrationDecision[] =>
  decisions.flatMap((decision) => {
    if ("enum" in decision || "kind" in decision || decision.resolution.action !== "rename") {
      return [];
    }
    const { column, resolution, table } = decision;
    return [
      column === undefined
        ? {
            ...decision,
            resolution: { action: "rename" as const, target: table.name },
            table: { ...table, name: resolution.target },
          }
        : {
            ...decision,
            column: resolution.target,
            resolution: { action: "rename" as const, target: column },
          },
    ];
  });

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
    const flows = yield* collectPairFlows(
      dialect,
      chain,
      {
        down: "sql" in parseDown(pair.down) ? { path: pair.downPath, sql: pair.down } : undefined,
        up: { path: pair.upPath, sql: pair.up },
      },
      // As validation replays it: the externals of the generated schema.
      after.externals,
    );
    if (!flows) {
      return [];
    }
    const before = parent.database;
    const typeChange = dialect.typeChange;
    return (
      [
        [pair.upPath, { after, before, decisions, flows: flows.up, typeChange }],
        [
          pair.downPath,
          {
            after: before,
            before: after,
            decisions: invertedRenames(decisions),
            flows: flows.down,
            typeChange,
          },
        ],
      ] as const
    ).flatMap(([path, input]) =>
      classifyFlows(input)
        .filter((item) => item.class === "authored")
        .map((item) => `${path}: statement ${item.statement + 1}`),
    );
  });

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
          if ((yield* io(path, () => readOptional(path))) !== undefined) {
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
        if (unchanged && draft && dialect.experimental) {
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
        if (migrated.length && dialect.experimental === true) {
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
        const { questions, target } = yield* validatePairWithQuestions(
          dialect,
          directory,
          baseline,
          { down: rendered.down, downPath, up: rendered.up, upPath },
          after,
          // A draft fails the structural loss check until it is filled.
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
          // Finalize holds no schema file: a draft's header carries the replay's digest.
          const draftUp = rendered.up.replace(
            /^(-- uncutsql-chain v1 \S+ )[a-f0-9]{64}/,
            `$1${schemaDigest(target)}`,
          );
          yield* io(directory, async () => {
            await writeNew(upPath, draftUp);
            try {
              await writeNew(downPath, rendered.down);
            } catch (cause) {
              await remove(upPath);
              throw cause;
            }
          });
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
          io(directory, () =>
            publishMigrationPairs(directory, {
              lock: JSON.stringify(lock, null, 2) + "\n",
              mode: "generate",
              pair: { down: rendered.down, id, up: rendered.up },
            }),
          ),
        );
        return {
          lockPath: join(directory, lockName),
          migrationPath: join(directory, pairNames(id).up),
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
    io(writerPath, async () => {
      if (create) {
        await mkdir(directory, { recursive: true });
      }
      try {
        return await open(writerPath, "wx");
      } catch (cause) {
        if (hasCode(cause, "EEXIST")) {
          await checkPublicationStage(directory, { writerLockHeld: false });
          throw new Error(
            "Another command is reading or generating migrations, or was interrupted. Inspect the output and remove this writer lock only when no command is using the directory.",
          );
        }
        throw cause;
      }
    }),
    () =>
      io(directory, () => checkPublicationStage(directory, { writerLockHeld: true })).pipe(
        Effect.andThen(use),
      ),
    (handle) =>
      io(writerPath, async () => {
        try {
          await handle.close();
        } finally {
          await remove(writerPath);
        }
      }),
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
