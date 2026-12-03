import { readFile, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Result } from "effect";

import { ParseError } from "@uncutsql/codec";
import {
  changedExternals,
  decodeDatabaseSchema,
  diffStructures,
  SchemaDiffError,
} from "@uncutsql/core";
import type {
  DatabaseSchema,
  Dialect,
  DiffDiagnostic,
  ExternalChange,
  MigrationSource,
  StatementEdit,
} from "@uncutsql/core";

import { ApplicationError, describeChanges, loadRange, replayDocuments } from "./apply.ts";
import {
  checkMigrationFiles,
  describeExternalChange,
  readMigrationLock,
  syncDirectory,
  withMigrationDirectoryLock,
  writeNew,
} from "./generate.ts";
import type { ConfirmExternals } from "./generate.ts";
import { baselineFilename, hashMigration, migrationFilename, schemaDigest } from "./lock.ts";
import type { SchemaLock } from "./lock.ts";
import { decodeRebaseDecisions, keptResolution, retargetable } from "./rebase-decisions.ts";
import type { RebaseDecision, RebaseDecisions, RebaseResolution } from "./rebase-decisions.ts";
import { toDesiredSchema } from "./schema-input.ts";

const lockName = "uncutsql.lock.json";
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const fail = (text: string) => Effect.fail(new ApplicationError({ message: text }));
const io = <A>(label: string, operation: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new ApplicationError({ message: `${label}: ${message(cause)}` }),
    try: operation,
  });

interface ChainFile {
  readonly id: number;
  readonly name: string;
  readonly sha256: string;
  readonly sql: string;
}

interface Chain {
  readonly directory: string;
  readonly files: readonly ChainFile[];
  readonly lock: SchemaLock;
  readonly lockSource: string;
}

/** The checks `verify` runs first; call under the directory writer lock. */
const readChain = (directory: string, dialect: string) =>
  Effect.gen(function* () {
    const lock = yield* readMigrationLock(directory, dialect).pipe(
      Effect.mapError(
        (error) => new ApplicationError({ message: `${directory}: ${error.message}` }),
      ),
    );
    yield* checkMigrationFiles(directory, lock);
    const loaded = yield* loadRange(directory, lock, { id: 0, sha256: null }, "verify");
    const lockPath = join(directory, lockName);
    return {
      directory,
      files: loaded.map(({ baselineCheckpoint, id, sha256, sql }: MigrationSource) => ({
        id,
        name: baselineCheckpoint === undefined ? migrationFilename(id) : baselineFilename(id),
        sha256,
        sql,
      })),
      lock,
      lockSource: yield* io(lockPath, () => readFile(lockPath, "utf8")),
    } satisfies Chain;
  });

/** The hash at a position: a compacted baseline stands for its prefix with its checkpoint. */
const hashAt = ({ files, lock }: Chain, id: number) =>
  lock.baseline?.id === id
    ? lock.baseline.checkpoint
    : files.find((file) => file.id === id)?.sha256;

/** The last migration ID of the longest common prefix (ADR 0037 Decision 1). */
const commonPrefix = (branch: Chain, target: Chain) =>
  Effect.gen(function* () {
    // Below the first comparable position one chain only has a compacted range.
    const first = Math.max(branch.lock.baseline?.id ?? 1, target.lock.baseline?.id ?? 1);
    const end = Math.min(branch.lock.lastMigrationId, target.lock.lastMigrationId);
    let common = 0;
    for (let id = first; id <= end && hashAt(branch, id) === hashAt(target, id); id++) {
      common = id;
    }
    if (common) {
      return common;
    }
    return yield* fail(
      first === 1
        ? `${branch.directory} and ${target.directory} share no migration`
        : `The migrations of ${branch.directory} and ${target.directory} do not match at migration ${first}: the branch's own migrations would start inside a compacted range, or the chains share no migration`,
    );
  });

/**
 * Parses each file as one document. Parsing stops at the first file that does not parse, whose
 * message is returned with the documents before it.
 */
const parseFiles = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  files: readonly ChainFile[],
) =>
  Effect.gen(function* () {
    const parts: Ast[] = [];
    for (const file of files) {
      const parsed = yield* Effect.result(dialect.parse(file.sql));
      if (Result.isFailure(parsed)) {
        const path = join(directory, file.name);
        const error: Error = parsed.failure;
        const location = error instanceof ParseError ? `${path}:${error.line}` : path;
        return { failure: `${location}: ${error.message}`, parts };
      }
      parts.push(parsed.success);
    }
    return { failure: undefined, parts };
  });

interface ReplayFile {
  readonly directory: string;
  readonly file: ChainFile;
}

/** `<file> statement <n>: <message>` per failure, numbered as `verify` numbers statements. */
const describeFailures = (
  files: readonly ReplayFile[],
  diagnostics: readonly DiffDiagnostic[],
  fallback: string,
) =>
  diagnostics
    .map(({ document, message: text, statement }) => {
      if (statement === undefined) {
        return `${fallback}: ${text}`;
      }
      const { directory, file } = files[document ?? 0]!;
      return `${join(directory, file.name)} statement ${statement + 1}: ${text}`;
    })
    .join("\n");

const replayFailure = (files: readonly ReplayFile[], error: Error, fallback: string) =>
  error instanceof SchemaDiffError
    ? describeFailures(files, error.diagnostics, fallback)
    : `${fallback}: ${error.message}`;

/** The original index of the statement at `index` once the skipped statements are removed. */
const originalIndex = (edits: ReadonlyMap<number, StatementEdit>, index: number) => {
  let original = index;
  for (const edit of [...edits.values()].sort((a, b) => a.statement - b.statement)) {
    if (edit.action === "skip" && edit.statement <= original) {
      original++;
    }
  }
  return original;
};

/** The source of `file` with `edits` applied, parsed again. A refusal is a message. */
const editFile = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  file: ChainFile,
  edits: ReadonlyMap<number, StatementEdit>,
) =>
  Effect.gen(function* () {
    if (!dialect.editStatements) {
      return yield* fail(unsupportedEdits(dialect.name));
    }
    const sql = yield* dialect.editStatements(file.sql, [...edits.values()]);
    return { ast: yield* dialect.parse(sql), sql };
  });

const unsupportedEdits = (dialect: string) =>
  `skip and retarget are not supported yet for the ${dialect} dialect`;

/** Answers one failing statement; `pending` leaves it unanswered. */
type Answer<E, R> = (failure: RebaseDecision) => Effect.Effect<RebaseResolution, E, R>;

interface BranchFile {
  /** Empty when the migration keeps its SQL. */
  readonly edits: readonly StatementEdit[];
  readonly file: ChainFile;
  readonly sql: string;
}

/**
 * Replays the target chain, then the branch's own migrations on it. Failing statements are
 * answered in chain order, and each answer is applied before a later failure is asked, so a
 * statement fails here only if it fails with the earlier answers. With `strict`, an answer that
 * cannot be applied, or a retargeted statement that still fails, fails the replay; otherwise the
 * answer is returned and has no effect.
 */
const replayRebased = <Ast, Plan, E extends Error, R, E2, R2>(
  dialect: Dialect<Ast, Plan, E, R>,
  target: Chain,
  branch: string,
  own: readonly ChainFile[],
  externals: DatabaseSchema["externals"],
  answer: Answer<E2, R2>,
  strict: boolean,
) =>
  Effect.gen(function* () {
    const files: ReplayFile[] = [
      ...target.files.map((file) => ({ directory: target.directory, file })),
      ...own.map((file) => ({ directory: branch, file })),
    ];
    const replay = (parts: readonly Ast[], fallback: string) =>
      replayDocuments(dialect, parts, externals).pipe(
        Effect.mapError(
          (error) => new ApplicationError({ message: replayFailure(files, error, fallback) }),
        ),
      );

    const base = yield* parseFiles(dialect, target.directory, target.files);
    // The statements before a file that does not parse are reported first.
    const baseStructure = base.parts.length
      ? yield* replay(base.parts, target.directory)
      : undefined;
    if (base.failure !== undefined) {
      return yield* fail(base.failure);
    }

    const added = yield* parseFiles(dialect, branch, own);
    const parts = [...base.parts, ...added.parts];
    if (added.failure !== undefined) {
      if (added.parts.length) {
        yield* replay(parts, branch);
      }
      return yield* fail(added.failure);
    }

    const rebased: BranchFile[] = own.map((file) => ({ edits: [], file, sql: file.sql }));
    const edits = own.map(() => new Map<number, StatementEdit>());
    const decisions: RebaseDecision[] = [];
    const seen = new Set<string>();
    let tip = baseStructure!;
    let failure: string | undefined;
    while (added.parts.length) {
      const result = yield* Effect.result(replayDocuments(dialect, parts, externals));
      if (Result.isSuccess(result)) {
        tip = result.success;
        break;
      }
      const error: Error = result.failure;
      if (!(error instanceof SchemaDiffError)) {
        return yield* fail(`${branch}: ${error.message}`);
      }
      // Located in the branch's original files.
      const diagnostics = error.diagnostics.map((diagnostic) => {
        const index = (diagnostic.document ?? 0) - base.parts.length;
        return diagnostic.statement === undefined || index < 0
          ? diagnostic
          : { ...diagnostic, statement: originalIndex(edits[index]!, diagnostic.statement) };
      });
      const failing = diagnostics.flatMap((diagnostic) => {
        const index = (diagnostic.document ?? 0) - base.parts.length;
        const { statement } = diagnostic;
        return statement === undefined || index < 0 ? [] : [{ diagnostic, index, statement }];
      });
      failure = describeFailures(files, diagnostics, branch);
      if (
        strict &&
        failing.some(({ index, statement }) => edits[index]!.get(statement)?.action === "retarget")
      ) {
        return yield* fail(`${failure}\nA retargeted statement still fails. Nothing was written.`);
      }

      let applied = false;
      for (const { diagnostic, index, statement } of failing.sort(
        (a, b) => a.index - b.index || a.statement - b.statement,
      )) {
        const { file } = rebased[index]!;
        const id = `${file.sha256}/${statement + 1}`;
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        const pending: RebaseDecision = {
          code: diagnostic.code,
          id,
          message: diagnostic.message,
          migration: file.name,
          resolution: { action: "pending" },
          statement: statement + 1,
        };
        const resolution = yield* answer(pending);
        decisions.push({ ...pending, resolution });
        if (resolution.action === "pending") {
          continue;
        }
        const next = new Map(edits[index]).set(
          statement,
          resolution.action === "skip"
            ? { action: "skip", statement }
            : { action: "retarget", diagnostic, statement, target: resolution.target },
        );
        const edited = yield* Effect.result(
          resolution.action === "retarget" && !retargetable(diagnostic.code)
            ? fail(`retarget does not answer ${diagnostic.code}, only Undeclared<Kind> failures`)
            : editFile(dialect, file, next),
        );
        if (Result.isFailure(edited)) {
          if (strict) {
            const error: Error = edited.failure;
            return yield* fail(
              `${join(branch, file.name)} statement ${statement + 1}: ${error.message}`,
            );
          }
          continue;
        }
        edits[index] = next;
        parts[base.parts.length + index] = edited.success.ast;
        rebased[index] = { edits: [...next.values()], file, sql: edited.success.sql };
        applied = true;
        break;
      }
      if (!applied) {
        break;
      }
      failure = undefined;
    }

    if (failure !== undefined) {
      return { decisions, failure };
    }
    const structures: DatabaseSchema[] = [];
    for (let count = 1; count < own.length; count++) {
      structures.push(yield* replay(parts.slice(0, base.parts.length + count), branch));
    }
    if (own.length) {
      structures.push(tip);
    }
    return { decisions, failure, rebased, structures, tip };
  });

/** Externals that neither lock declares the same way, described against the target's lock. */
const unconfirmedExternals = (
  branch: SchemaLock,
  target: SchemaLock,
  after: DatabaseSchema,
): readonly ExternalChange[] => {
  const key = (item: ExternalChange) => JSON.stringify([item.kind, item.key]);
  const unknown = new Set(changedExternals(branch.database.externals, after.externals).map(key));
  return changedExternals(target.database.externals, after.externals).filter((item) =>
    unknown.has(key(item)),
  );
};

interface Output {
  readonly contents: string;
  readonly name: string;
}

/**
 * Publishes as `generate` does: stage, rename into place, remove the numbered files that are not
 * in the result, and rename the lock last.
 */
const publish = async (
  directory: string,
  writes: readonly Output[],
  removals: readonly string[],
) => {
  const staged: { path: string; target: string }[] = [];
  let changed = false;
  try {
    for (const { contents, name } of writes) {
      const path = join(directory, `.${name}.tmp`);
      await writeNew(path, contents);
      staged.push({ path, target: join(directory, name) });
    }
    // The lock is staged last in `writes`, so it is renamed after every other change.
    const lock = staged.pop()!;
    for (const { path, target } of staged) {
      await rename(path, target);
      changed = true;
    }
    for (const name of removals) {
      await unlink(join(directory, name));
      changed = true;
    }
    await syncDirectory(directory);
    await rename(lock.path, lock.target);
    await syncDirectory(directory);
  } catch (cause) {
    // Renamed files no longer have their staging path.
    await Promise.allSettled(staged.map(({ path }) => unlink(path)));
    await Promise.allSettled([unlink(join(directory, `.${lockName}.tmp`))]);
    throw new Error(
      changed
        ? `Rebase was interrupted and the files may not match the lock; restore the directory from version control and rerun: ${message(cause)}`
        : `Rebase was not committed: ${message(cause)}`,
    );
  }
};

/** An edited migration cannot keep a down section rendered for its original statements. */
const editedBody = (body: string, statements: readonly number[]) => {
  const lines = body.split("\n");
  const start = lines[0]!.startsWith("-- uncutsql-down unavailable: ")
    ? 1
    : lines[0] === "-- uncutsql-down v1"
      ? lines.indexOf("-- uncutsql-up") + 1
      : 0;
  return [
    `-- uncutsql-down unavailable: rebase edited statements ${statements.join(", ")} of the up SQL.`,
    ...lines.slice(start),
  ].join("\n");
};

/** Reads both chains under their directory writer locks and hands them to `use`. */
const withChains = <Ast, Plan, E extends Error, R, A, E2, R2>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  onto: string,
  managedSchemas: readonly string[] | undefined,
  use: (chains: {
    readonly after: DatabaseSchema;
    readonly branch: Chain;
    readonly common: number;
    readonly own: readonly ChainFile[];
    readonly target: Chain;
  }) => Effect.Effect<A, E2, R2>,
) =>
  Effect.gen(function* () {
    const after = yield* toDesiredSchema(dialect, ast, managedSchemas);
    yield* decodeDatabaseSchema(after).pipe(
      Effect.mapError((error) => new ApplicationError({ message: error.message })),
    );
    const paths = yield* Effect.forEach([directory, onto], (path) =>
      io(path, () => realpath(path)),
    );
    if (paths[0] === paths[1]) {
      return yield* fail("--onto must be another directory than the migrations directory");
    }
    const run = Effect.gen(function* () {
      const branch = yield* readChain(directory, dialect.name);
      const target = yield* readChain(onto, dialect.name);
      const common = yield* commonPrefix(branch, target);
      const own = branch.files.filter((file) => file.id > common);
      return yield* use({ after, branch, common, own, target });
    });
    return yield* withMigrationDirectoryLock(
      directory,
      false,
      withMigrationDirectoryLock(onto, false, run),
    );
  });

const decodeDecisions = (value: unknown) =>
  Effect.try({
    catch: (cause) => new ApplicationError({ message: message(cause) }),
    try: () => decodeRebaseDecisions(value),
  });

/**
 * The rebase decision document of the current failures, every one pending, or, with the parsed
 * content of an existing file, with the answers of the ids that still fail (ADR 0037 Decision 4).
 * Writes no migration.
 */
export const prepareRebaseDecisions = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  onto: string,
  managedSchemas?: readonly string[],
  previous?: unknown,
) =>
  Effect.gen(function* () {
    const answered = previous === undefined ? undefined : yield* decodeDecisions(previous);
    return yield* withChains(
      dialect,
      ast,
      directory,
      onto,
      managedSchemas,
      ({ after, own, target }) =>
        Effect.map(
          replayRebased(
            dialect,
            target,
            directory,
            own,
            dialect.supportsExternals ? after.externals : undefined,
            (failure) =>
              Effect.succeed(answered ? keptResolution(answered, failure) : failure.resolution),
            false,
          ),
          ({ decisions }): RebaseDecisions => ({
            decisions,
            onto: target.lock.lastMigrationSha256!,
            version: 1,
          }),
        ),
    );
  });

/** How the failing statements are answered; without it every failure is final. */
export type RebaseAnswers<E, R> =
  /** The parsed content of the decision file at `path`. */
  | { readonly decisions: unknown; readonly path: string }
  /** Asked for each failing statement, in chain order. */
  | { readonly ask: Answer<E, R> };

/** Why a decision file does not answer exactly the current failures. */
const mismatches = (file: RebaseDecisions, failures: readonly RebaseDecision[]) => {
  const listed = new Set(file.decisions.map(({ id }) => id));
  const failing = new Set(failures.map(({ id }) => id));
  const line = ({ migration, statement }: RebaseDecision, text: string) =>
    `${migration} statement ${statement}: ${text}`;
  return [
    ...failures
      .filter(({ resolution }) => resolution.action === "pending")
      .map((item) =>
        line(
          item,
          `${listed.has(item.id) ? "the decision is pending" : "no decision"}: ${item.message}`,
        ),
      ),
    ...file.decisions
      .filter(({ id }) => !failing.has(id))
      .map((item) => line(item, "the decision no longer applies; the statement does not fail")),
  ];
};

export interface RebaseResult {
  /** Files copied from the target, in chain order. */
  readonly copied: readonly string[];
  /** The branch migrations whose statements rebase decisions changed, with their new names. */
  readonly edited: readonly {
    readonly from: string;
    /** 1-based statement numbers of the original file. */
    readonly retargeted: readonly number[];
    readonly skipped: readonly number[];
    readonly to: string;
  }[];
  /** The branch migrations that keep their SQL, with their new names. */
  readonly kept: readonly { readonly from: string; readonly to: string }[];
  /** Absent when nothing was written because the target is a prefix of the branch. */
  readonly lockPath?: string;
}

/**
 * `uncutsql rebase` (ADR 0037 Decisions 1 to 4 and 7): replays the migrations of `directory` that
 * `onto` lacks on top of the `onto` chain, applies the answers to failing statements, then writes
 * the result into `directory`. Any unanswered failure writes nothing. No database is opened.
 */
export const rebaseGenerated = <
  Ast,
  Plan,
  E extends Error,
  R,
  E2 = never,
  R2 = never,
  E3 = never,
  R3 = never,
>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  onto: string,
  managedSchemas?: readonly string[],
  confirmExternals?: ConfirmExternals<E2, R2>,
  answers?: RebaseAnswers<E3, R3>,
) =>
  Effect.gen(function* () {
    const reviewed =
      answers && "path" in answers
        ? yield* decodeDecisions(answers.decisions).pipe(
            Effect.mapError(
              (error) => new ApplicationError({ message: `${answers.path}: ${error.message}` }),
            ),
          )
        : undefined;
    const refresh =
      answers && "path" in answers
        ? `Run rebase --merge-decisions=${answers.path} to refresh the file. Nothing was written.`
        : "";
    const answer: Answer<E3, R3> = (failure) => {
      if (reviewed) {
        return Effect.succeed(
          reviewed.decisions.find(({ id }) => id === failure.id)?.resolution ?? failure.resolution,
        );
      }
      return answers && "ask" in answers && dialect.editStatements
        ? answers.ask(failure)
        : Effect.succeed(failure.resolution);
    };

    return yield* withChains(
      dialect,
      ast,
      directory,
      onto,
      managedSchemas,
      ({ after, branch, common, own, target }) =>
        Effect.gen(function* () {
          if (reviewed && reviewed.onto !== target.lock.lastMigrationSha256) {
            return yield* fail(
              `${answers && "path" in answers ? answers.path : ""}: the decisions were written for another tip of ${onto}. ${refresh}`,
            );
          }
          const replayed = yield* replayRebased(
            dialect,
            target,
            directory,
            own,
            dialect.supportsExternals ? after.externals : undefined,
            answer,
            true,
          );
          if (reviewed) {
            const problems = mismatches(reviewed, replayed.decisions);
            if (problems.length) {
              return yield* fail([...problems, refresh].join("\n"));
            }
          }
          if (replayed.failure !== undefined) {
            if (!replayed.decisions.length) {
              return yield* fail(replayed.failure);
            }
            return yield* fail(
              `${replayed.failure}\n${
                dialect.editStatements
                  ? "Answer with --interactive, or with --write-decisions and then --decisions <file>."
                  : `${unsupportedEdits(dialect.name)}.`
              } Nothing was written.`,
            );
          }
          const { rebased: files, structures, tip } = replayed;

          const diff = yield* diffStructures(dialect, tip!, after);
          if (diff.changes.length) {
            return yield* fail(
              `Replayed migrations differ from the schema sources: ${describeChanges(diff)}\nNothing was written.`,
            );
          }
          if (common === target.lock.lastMigrationId) {
            return { copied: [], edited: [], kept: [] } satisfies RebaseResult;
          }

          let parent = target.lock.lastMigrationSha256;
          const numbered = files!.map(({ edits, file, sql }, index) => {
            const id = target.lock.lastMigrationId + index + 1;
            const digest = schemaDigest(index === own.length - 1 ? after : structures![index]!);
            const body = sql.slice(sql.indexOf("\n") + 1);
            const numbers = (action?: StatementEdit["action"]) =>
              edits
                .filter((edit) => action === undefined || edit.action === action)
                .map((edit) => edit.statement + 1)
                .sort((a, b) => a - b);
            const contents = `-- uncutsql-chain v1 ${parent} ${digest}\n${edits.length ? editedBody(body, numbers()) : body}`;
            parent = hashMigration(contents);
            return {
              contents,
              from: file.name,
              id,
              name: migrationFilename(id),
              retargeted: numbers("retarget"),
              skipped: numbers("skip"),
            };
          });
          const last = numbered.at(-1);
          if (last && !Number.isSafeInteger(last.id)) {
            return yield* fail("Migration ID range exhausted");
          }

          const externals = last ? unconfirmedExternals(branch.lock, target.lock, after) : [];
          if (externals.length && !(confirmExternals && (yield* confirmExternals(externals)))) {
            return yield* fail(
              [
                "New or changed externals need confirmation before they are written to the lock:",
                ...externals.map((item) => `  ${describeExternalChange(item)}`),
                "Check that they match the database, then run rebase with --confirm-externals.",
              ].join("\n"),
            );
          }

          const lock: SchemaLock | undefined = last && {
            ...(target.lock.baseline && { baseline: target.lock.baseline }),
            database: after,
            dialect: dialect.name,
            formatVersion: 2,
            lastMigrationId: last.id,
            lastMigrationSha256: parent,
          };
          const result: readonly Output[] = [
            ...target.files.map(({ name, sql }) => ({ contents: sql, name })),
            ...numbered,
          ];
          const present = new Map(branch.files.map((file) => [file.name, file.sql]));
          const writes = result.filter(({ contents, name }) => present.get(name) !== contents);
          const names = new Set(result.map(({ name }) => name));
          // Complete publication before releasing the writer locks on interruption.
          yield* Effect.uninterruptible(
            io(directory, () =>
              publish(
                directory,
                [
                  ...writes,
                  {
                    contents: lock ? `${JSON.stringify(lock, null, 2)}\n` : target.lockSource,
                    name: lockName,
                  },
                ],
                [...present.keys()].filter((name) => !names.has(name)),
              ),
            ),
          );
          const changed = ({ retargeted, skipped }: (typeof numbered)[number]) =>
            retargeted.length + skipped.length > 0;
          return {
            copied: target.files
              .filter(({ name, sql }) => present.get(name) !== sql)
              .map((f) => f.name),
            edited: numbered.filter(changed).map(({ from, name, retargeted, skipped }) => ({
              from,
              retargeted,
              skipped,
              to: name,
            })),
            kept: numbered
              .filter((item) => !changed(item))
              .map(({ from, name }) => ({ from, to: name })),
            lockPath: join(directory, lockName),
          } satisfies RebaseResult;
        }),
    );
  });
