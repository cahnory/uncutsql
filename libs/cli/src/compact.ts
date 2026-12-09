import { join } from "node:path";

import { Effect } from "effect";

import type { MigrationExecutor } from "@uncutsql/core";
import { hashMigrationPair } from "@uncutsql/core";

import { loadRange } from "./chain.ts";
import { checkMigrationFiles, readMigrationLock, withMigrationDirectoryLock } from "./generate.ts";
import { GenerationError } from "./lock.ts";
import { baselinePairNames, pairNames, unavailableDown } from "./migration-pair.ts";
import { publishMigrationPairsOrReport } from "./publication.ts";
import { replayOptions } from "./replay.ts";

export interface CompactionPreview {
  readonly baselinePath: string;
  readonly id: number;
  readonly lockPath: string;
  readonly removed: readonly string[];
}

const io = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) =>
      new GenerationError({ message: cause instanceof Error ? cause.message : String(cause) }),
    try: operation,
  });

export const compactGenerated = (
  executor: MigrationExecutor,
  directory: string,
  id: number,
  confirm: (preview: CompactionPreview) => Effect.Effect<boolean, Error>,
  replayDatabase?: string,
) =>
  withMigrationDirectoryLock(
    directory,
    false,
    Effect.gen(function* () {
      const lock = yield* readMigrationLock(directory, executor.dialect);
      if (!executor.compact) {
        return yield* Effect.fail(
          new GenerationError({ message: "Driver does not support compaction" }),
        );
      }
      if (
        !Number.isSafeInteger(id) ||
        id <= (lock.baseline?.id ?? 1) ||
        id > lock.lastMigrationId
      ) {
        return yield* Effect.fail(
          new GenerationError({
            message:
              "Choose an existing migration ID beyond the first migration or current baseline",
          }),
        );
      }
      yield* checkMigrationFiles(directory, lock);
      const sources = yield* loadRange(directory, lock, { id: 0, sha256: null }, "up");
      const prefix = sources.filter((file) => file.id <= id);
      const superseded = prefix.map((file) => ({
        baseline: file.id === lock.baseline?.id,
        id: file.id,
      }));
      const removed = superseded.flatMap(({ baseline, id }) => {
        const names = baseline ? baselinePairNames(id) : pairNames(id);
        return [join(directory, names.up), join(directory, names.down)];
      });
      const baselinePath = join(directory, baselinePairNames(id).up);
      const lockPath = join(directory, "uncutsql.lock.json");
      const preview = { baselinePath, id, lockPath, removed };
      if (!(yield* confirm(preview))) {
        return false;
      }
      const tip = prefix[prefix.length - 1]!;
      const rendered = yield* executor.compact(prefix, replayOptions(lock, replayDatabase));
      const sql = `-- uncutsql-chain v1 root ${tip.schemaHash}\n${rendered}`;
      const down = unavailableDown("Compacted baseline.");
      const baseline = { checkpoint: tip.sha256, id, sha256: hashMigrationPair(sql, down) };
      yield* Effect.uninterruptible(
        io(() =>
          publishMigrationPairsOrReport(directory, {
            lock: JSON.stringify({ ...lock, baseline }, null, 2) + "\n",
            mode: "compact",
            pair: { baseline: true, down, id, up: sql },
            remove: superseded,
          }),
        ),
      );
      return true;
    }),
  );
