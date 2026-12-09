import { link, lstat, mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { join } from "node:path";

import { baselinePairNames, draftNames, pairNames } from "./migration-pair.ts";

const stageName = ".uncutsql-publication";
const lockName = "uncutsql.lock.json";
const isMissing = (cause: unknown) =>
  cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT";

export async function removeIfPresent(path: string) {
  try {
    await unlink(path);
  } catch (cause) {
    if (!isMissing(cause)) {
      throw cause;
    }
  }
}

export async function syncDirectory(directory: string) {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

export async function writeNew(path: string, contents: string | Uint8Array) {
  const handle = await open(path, "wx");
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    await handle.close();
  } catch (cause) {
    try {
      await handle.close();
    } catch {
      /* Preserve the write failure. */
    }
    try {
      await removeIfPresent(path);
    } catch (cleanup) {
      throw new Error(`${message(cause)}; cleanup failed: ${message(cleanup)}`);
    }
    throw cause;
  }
}

export async function checkPublicationStage(
  directory: string,
  { writerLockHeld }: { readonly writerLockHeld: boolean },
) {
  const stage = join(directory, stageName);
  try {
    await lstat(stage);
  } catch (cause) {
    if (isMissing(cause)) {
      return;
    }
    throw cause;
  }
  const status = writerLockHeld
    ? "Interrupted migration publication"
    : "A migration publication is in progress or was interrupted";
  throw new Error(
    `${status} (${stage}). Confirm the writer has stopped, restore or finish a consistent snapshot, then remove the staging directory and any stale writer lock.`,
  );
}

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
  link: (source: string, target: string) => link(source, target),
  mkdir: (path: string) => mkdir(path),
  rename: (source: string, target: string) => rename(source, target),
  rm: (path: string) => rm(path, { recursive: true }),
  syncDirectory,
  unlink: (path: string) => unlink(path),
  writeNew,
};
const namesFor = ({ baseline, id }: Pair) => (baseline ? baselinePairNames(id) : pairNames(id));
const byId = (a: Pair, b: Pair) => a.id - b.id;

/** `publishMigrationPairs`, with the recovery instructions in a failure that keeps the stage. */
export async function publishMigrationPairsOrReport(directory: string, plan: PublicationPlan) {
  try {
    await publishMigrationPairs(directory, plan);
  } catch (cause) {
    try {
      await checkPublicationStage(directory, { writerLockHeld: true });
    } catch (kept) {
      throw new Error(`${message(cause)}. ${message(kept)}`);
    }
    throw cause;
  }
}

/** Publishes a snapshot while the caller holds the destination writer lock. */
export async function publishMigrationPairs(
  directory: string,
  plan: PublicationPlan,
  overrides?: Partial<typeof fileSystem>,
) {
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
  const removeSuperseded = async () => {
    for (const name of removedNames) {
      await fs.unlink(join(directory, name));
    }
  };
  const removeStage = async () => {
    await fs.rm(stage);
    await fs.syncDirectory(directory);
  };

  await fs.mkdir(stage);
  const publishedLinks: string[] = [];
  let rebaseStarted = false;
  try {
    await fs.syncDirectory(directory);
    for (const { contents, name } of writes) {
      await fs.writeNew(join(stage, name), contents);
    }
    await fs.writeNew(stagedLock, plan.lock);
    await fs.syncDirectory(stage);

    for (const { name } of writes) {
      const source = join(stage, name);
      const target = join(directory, name);
      if (plan.mode === "rebase") {
        rebaseStarted = true;
        await fs.rename(source, target);
      } else {
        await fs.link(source, target);
        publishedLinks.push(target);
      }
    }
    if (plan.mode === "rebase" && removedNames.length > 0) {
      rebaseStarted = true;
      await removeSuperseded();
    }
    await fs.syncDirectory(directory);
    await fs.rename(stagedLock, join(directory, lockName));
  } catch (cause) {
    if (!rebaseStarted) {
      try {
        const results = await Promise.allSettled(publishedLinks.map((path) => fs.unlink(path)));
        const failedRemoval = results.find((result) => result.status === "rejected");
        if (failedRemoval) {
          throw failedRemoval.reason;
        }
        await fs.syncDirectory(directory);
        await removeStage();
      } catch (cleanup) {
        throw new AggregateError(
          [cause, cleanup],
          `${message(cause)}. Publication cleanup failed (${stage}). ${message(cleanup)}`,
        );
      }
    }
    throw cause;
  }

  await fs.syncDirectory(directory);
  if (plan.mode === "compact") {
    await removeSuperseded();
    await fs.syncDirectory(directory);
  }
  await removeStage();
  if (plan.mode === "finalize") {
    // The stage is gone first: an interruption here leaves a finalized migration and a stale
    // draft, which `finalize` refuses and `discard` removes.
    for (const name of Object.values(draftNames)) {
      try {
        await fs.unlink(join(directory, name));
      } catch (cause) {
        if (!isMissing(cause)) {
          throw cause;
        }
      }
    }
    await fs.syncDirectory(directory);
  }
}
