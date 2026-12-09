import { link, lstat, mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Result } from "effect";

import { FileSystemError, hasCode, tryFileSystem } from "./file-system.ts";
import { baselinePairNames, draftNames, pairNames } from "./migration-pair.ts";

const stageName = ".uncutsql-publication";
const lockName = "uncutsql.lock.json";
const isMissing = hasCode("ENOENT");

export const removeIfPresent = (path: string) =>
  tryFileSystem(() => unlink(path)).pipe(Effect.catchIf(isMissing, () => Effect.void));

export const syncDirectory = (directory: string) =>
  Effect.acquireUseRelease(
    tryFileSystem(() => open(directory, "r")),
    (handle) => tryFileSystem(() => handle.sync()),
    (handle) => tryFileSystem(() => handle.close()),
  );

export const writeNew = (path: string, contents: string | Uint8Array) =>
  Effect.gen(function* () {
    const handle = yield* tryFileSystem(() => open(path, "wx"));
    yield* tryFileSystem(async () => {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
      await handle.close();
    }).pipe(
      Effect.catch((error) =>
        // Preserve the write failure over a failed close.
        Effect.ignore(tryFileSystem(() => handle.close())).pipe(
          Effect.andThen(removeIfPresent(path)),
          Effect.mapError(
            (cleanup) =>
              new FileSystemError({
                cause: error.cause,
                message: `${error.message}; cleanup failed: ${cleanup.message}`,
              }),
          ),
          Effect.andThen(Effect.fail(error)),
        ),
      ),
    );
  });

export const checkPublicationStage = (
  directory: string,
  { writerLockHeld }: { readonly writerLockHeld: boolean },
) =>
  Effect.gen(function* () {
    const stage = join(directory, stageName);
    const present = yield* tryFileSystem(() => lstat(stage)).pipe(
      Effect.as(true),
      Effect.catchIf(isMissing, () => Effect.succeed(false)),
    );
    if (!present) {
      return;
    }
    const status = writerLockHeld
      ? "Interrupted migration publication"
      : "A migration publication is in progress or was interrupted";
    return yield* new FileSystemError({
      message: `${status} (${stage}). Confirm the writer has stopped, restore or finish a consistent snapshot, then remove the staging directory and any stale writer lock.`,
    });
  });

interface Pair {
  readonly baseline?: boolean;
  readonly id: number;
}

interface PairWrite extends Pair {
  readonly down: string | Uint8Array;
  readonly up: string | Uint8Array;
}

type PublicationPlan = { readonly lock: string } & (
  | { readonly mode: "generate"; readonly pair: PairWrite }
  | { readonly mode: "finalize"; readonly pair: PairWrite }
  | { readonly mode: "compact"; readonly pair: PairWrite; readonly remove: readonly Pair[] }
  | {
      readonly mode: "rebase";
      readonly pairs: readonly PairWrite[];
      readonly remove: readonly Pair[];
    }
);

const fileSystem = {
  link: (source: string, target: string) => tryFileSystem(() => link(source, target)),
  mkdir: (path: string) => tryFileSystem(() => mkdir(path)),
  rename: (source: string, target: string) => tryFileSystem(() => rename(source, target)),
  rm: (path: string) => tryFileSystem(() => rm(path, { recursive: true })),
  syncDirectory,
  unlink: (path: string) => tryFileSystem(() => unlink(path)),
  writeNew,
};
const namesFor = ({ baseline, id }: Pair) => (baseline ? baselinePairNames(id) : pairNames(id));
const byId = (a: Pair, b: Pair) => a.id - b.id;

/** `publishMigrationPairs`, with the recovery instructions in a failure that keeps the stage. */
export const publishMigrationPairsOrReport = (directory: string, plan: PublicationPlan) =>
  publishMigrationPairs(directory, plan).pipe(
    Effect.catch((error) =>
      checkPublicationStage(directory, { writerLockHeld: true }).pipe(
        Effect.mapError(
          (kept) =>
            new FileSystemError({
              cause: error.cause,
              message: `${error.message}. ${kept.message}`,
            }),
        ),
        Effect.andThen(Effect.fail(error)),
      ),
    ),
  );

/** Publishes a snapshot while the caller holds the destination writer lock. */
export const publishMigrationPairs = (
  directory: string,
  plan: PublicationPlan,
  overrides?: Partial<typeof fileSystem>,
) =>
  Effect.gen(function* () {
    const fs = { ...fileSystem, ...overrides };
    const stage = join(directory, stageName);
    const stagedLock = join(stage, lockName);
    const pairs = plan.mode === "rebase" ? plan.pairs.toSorted(byId) : [plan.pair];
    const writes = pairs.flatMap((pair) => {
      const { down, up } = namesFor(pair);
      return [
        { contents: pair.up, name: up },
        { contents: pair.down, name: down },
      ];
    });
    const removals =
      plan.mode === "generate" || plan.mode === "finalize"
        ? []
        : plan.mode === "rebase"
          ? plan.remove.toSorted(byId)
          : plan.remove;
    const removedNames = removals.flatMap((pair) => {
      const { down, up } = namesFor(pair);
      return [up, down];
    });
    const removeSuperseded = Effect.forEach(
      removedNames,
      (name) => fs.unlink(join(directory, name)),
      { discard: true },
    );
    const removeStage = fs.rm(stage).pipe(Effect.andThen(fs.syncDirectory(directory)));

    yield* fs.mkdir(stage);
    const publishedLinks: string[] = [];
    let rebaseStarted = false;
    const rollback = Effect.gen(function* () {
      const results = yield* Effect.forEach(
        publishedLinks,
        (path) => Effect.result(fs.unlink(path)),
        { concurrency: "unbounded" },
      );
      const failedRemoval = results.find(Result.isFailure);
      if (failedRemoval) {
        return yield* failedRemoval.failure;
      }
      yield* fs.syncDirectory(directory);
      yield* removeStage;
    });
    yield* Effect.gen(function* () {
      yield* fs.syncDirectory(directory);
      for (const { contents, name } of writes) {
        yield* fs.writeNew(join(stage, name), contents);
      }
      yield* fs.writeNew(stagedLock, plan.lock);
      yield* fs.syncDirectory(stage);

      for (const { name } of writes) {
        const source = join(stage, name);
        const target = join(directory, name);
        if (plan.mode === "rebase") {
          rebaseStarted = true;
          yield* fs.rename(source, target);
        } else {
          yield* fs.link(source, target);
          publishedLinks.push(target);
        }
      }
      if (plan.mode === "rebase" && removedNames.length > 0) {
        rebaseStarted = true;
        yield* removeSuperseded;
      }
      yield* fs.syncDirectory(directory);
      yield* fs.rename(stagedLock, join(directory, lockName));
    }).pipe(
      Effect.catch((cause) =>
        rebaseStarted
          ? Effect.fail(cause)
          : rollback.pipe(
              Effect.mapError(
                (cleanup) =>
                  new FileSystemError({
                    cause: new AggregateError([cause, cleanup]),
                    message: `${cause.message}. Publication cleanup failed (${stage}). ${cleanup.message}`,
                  }),
              ),
              Effect.andThen(Effect.fail(cause)),
            ),
      ),
    );

    yield* fs.syncDirectory(directory);
    if (plan.mode === "compact") {
      yield* removeSuperseded;
      yield* fs.syncDirectory(directory);
    }
    yield* removeStage;
    if (plan.mode === "finalize") {
      // The stage is gone first: an interruption here leaves a finalized migration and a stale
      // draft, which `finalize` refuses and `discard` removes.
      for (const name of Object.values(draftNames)) {
        yield* fs.unlink(join(directory, name)).pipe(Effect.catchIf(isMissing, () => Effect.void));
      }
      yield* fs.syncDirectory(directory);
    }
  });
