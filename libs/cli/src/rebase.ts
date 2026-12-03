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
import type { DatabaseSchema, Dialect, ExternalChange, MigrationSource } from "@uncutsql/core";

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
const replayFailure = (files: readonly ReplayFile[], error: Error, fallback: string) =>
  error instanceof SchemaDiffError
    ? error.diagnostics
        .map(({ document, message: text, statement }) => {
          if (statement === undefined) {
            return `${fallback}: ${text}`;
          }
          const { directory, file } = files[document ?? 0]!;
          return `${join(directory, file.name)} statement ${statement + 1}: ${text}`;
        })
        .join("\n")
    : `${fallback}: ${error.message}`;

/**
 * Replays the target chain, then the branch's own migrations on it. Returns the structure after
 * each branch migration; any failure fails with every failure that this run can find.
 */
const replayRebased = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  target: Chain,
  branch: string,
  own: readonly ChainFile[],
  externals: DatabaseSchema["externals"],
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
    const tip = added.parts.length ? yield* replay(parts, branch) : baseStructure!;
    if (added.failure !== undefined) {
      return yield* fail(added.failure);
    }
    const structures: DatabaseSchema[] = [];
    for (let count = 1; count < own.length; count++) {
      structures.push(yield* replay(parts.slice(0, base.parts.length + count), branch));
    }
    if (own.length) {
      structures.push(tip);
    }
    return { structures, tip };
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

export interface RebaseResult {
  /** Files copied from the target, in chain order. */
  readonly copied: readonly string[];
  /** The branch migrations that keep their SQL, with their new names. */
  readonly kept: readonly { readonly from: string; readonly to: string }[];
  /** Absent when nothing was written because the target is a prefix of the branch. */
  readonly lockPath?: string;
}

/**
 * `uncutsql rebase` without rebase decisions (ADR 0037 Decisions 1, 2 and 7): replays the
 * migrations of `directory` that `onto` lacks on top of the `onto` chain, then writes the result
 * into `directory`. Any failure writes nothing. No database is opened.
 */
export const rebaseGenerated = <Ast, Plan, E extends Error, R, E2 = never, R2 = never>(
  dialect: Dialect<Ast, Plan, E, R>,
  ast: Ast,
  directory: string,
  onto: string,
  managedSchemas?: readonly string[],
  confirmExternals?: ConfirmExternals<E2, R2>,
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
      const targetIsPrefix = common === target.lock.lastMigrationId;
      const own = branch.files.filter((file) => file.id > common);
      const { structures, tip } = yield* replayRebased(
        dialect,
        target,
        directory,
        own,
        dialect.supportsExternals ? after.externals : undefined,
      );

      const diff = yield* diffStructures(dialect, tip, after);
      if (diff.changes.length) {
        return yield* fail(
          `Replayed migrations differ from the schema sources: ${describeChanges(diff)}\nNothing was written.`,
        );
      }
      if (targetIsPrefix) {
        return { copied: [], kept: [] } satisfies RebaseResult;
      }

      let parent = target.lock.lastMigrationSha256;
      const rebased = own.map((file, index) => {
        const id = target.lock.lastMigrationId + index + 1;
        const digest = schemaDigest(index === own.length - 1 ? after : structures[index]!);
        const contents = `-- uncutsql-chain v1 ${parent} ${digest}\n${file.sql.slice(file.sql.indexOf("\n") + 1)}`;
        parent = hashMigration(contents);
        return { contents, from: file.name, id, name: migrationFilename(id) };
      });
      const last = rebased.at(-1);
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
        ...rebased,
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
      return {
        copied: target.files
          .filter(({ name, sql }) => present.get(name) !== sql)
          .map((f) => f.name),
        kept: rebased.map(({ from, name }) => ({ from, to: name })),
        lockPath: join(directory, lockName),
      } satisfies RebaseResult;
    });
    return yield* withMigrationDirectoryLock(
      directory,
      false,
      withMigrationDirectoryLock(onto, false, run),
    );
  });
