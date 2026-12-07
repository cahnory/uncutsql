import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";

import { hashMigrationPair } from "@uncutsql/core";
import type { Dialect } from "@uncutsql/core";

import { ApplicationError } from "./chain.ts";
import { fail, validateMigrationPair } from "./finalize.ts";
import type { MigrationPairText } from "./finalize.ts";
import { readBaseline, withMigrationDirectoryLock } from "./generate.ts";
import { chainHeaderPattern } from "./lock.ts";
import type { SchemaLock } from "./lock.ts";
import { draftNames, pairNames } from "./migration-pair.ts";
import { publishMigrationPairs, removeIfPresent } from "./publication.ts";

const lockName = "uncutsql.lock.json";

const readPresent = async (path: string) => {
  try {
    return await readFile(path);
  } catch (cause) {
    if (cause !== null && typeof cause === "object" && "code" in cause && cause.code === "ENOENT") {
      return undefined;
    }
    throw cause;
  }
};

const ioFailure = (label: string) => (cause: unknown) =>
  new ApplicationError({
    message: `${label}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

/**
 * ADR 0045 Decisions 2 to 4: turns `draft.up.sql` / `draft.down.sql` into migration `tip + 1`.
 * Reads neither schema files nor `uncutsql.decisions.json`; the replay is seeded with the parent
 * lock's externals, which the new lock keeps unchanged.
 */
export const finalizeDraft = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
) =>
  withMigrationDirectoryLock(
    directory,
    false,
    Effect.gen(function* () {
      const upPath = join(directory, draftNames.up);
      const downPath = join(directory, draftNames.down);
      const [upBytes, downBytes] = yield* Effect.tryPromise({
        catch: ioFailure(directory),
        try: () => Promise.all([readPresent(upPath), readPresent(downPath)]),
      });
      if (upBytes === undefined || downBytes === undefined) {
        return yield* fail(
          upBytes === undefined && downBytes === undefined
            ? `No draft to finalize (${upPath}, ${downPath}).`
            : `Incomplete draft: ${upBytes === undefined ? `${upPath} is missing, only ${downPath} is present` : `${downPath} is missing, only ${upPath} is present`}. Restore the missing file or discard the draft.`,
        );
      }
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const decode = (path: string, bytes: Uint8Array) =>
        Effect.try({ catch: ioFailure(path), try: () => decoder.decode(bytes) });
      const pair: MigrationPairText = {
        down: yield* decode(downPath, downBytes),
        downPath,
        up: yield* decode(upPath, upBytes),
        upPath,
      };
      const parent = yield* readBaseline(directory, dialect).pipe(
        Effect.mapError((error) => new ApplicationError({ message: error.message })),
      );
      const tip = parent.lastMigrationSha256 ?? "root";
      const header = chainHeaderPattern.exec(pair.up.split("\n", 1)[0]!);
      if (header && header[1] !== tip) {
        return yield* fail(
          `${upPath}: stale draft: its parent is ${header[1]!.slice(0, 12)} but the migration tip is ${tip.slice(0, 12)}. Discard the draft and generate it again.`,
        );
      }
      const id = parent.lastMigrationId + 1;
      if (!Number.isSafeInteger(id)) {
        return yield* fail("Migration ID range exhausted");
      }
      // ADR 0046 Decision 2.3: an experimental dialect refuses a draft holding any data statement.
      const dataStatements: { path: string; statement: number }[] = [];
      const target = yield* validateMigrationPair(
        dialect,
        directory,
        parent,
        pair,
        undefined,
        dialect.experimental === true
          ? (found) => {
              dataStatements.push(found);
            }
          : undefined,
      );
      const [dataStatement] = dataStatements;
      if (dataStatement !== undefined) {
        return yield* fail(
          `${dataStatement.path}: statement ${dataStatement.statement + 1}: data statements are not supported yet for ${dialect.name}`,
        );
      }
      const lock: SchemaLock = {
        ...("baseline" in parent && { baseline: parent.baseline }),
        database: {
          ...target,
          ...(parent.database.externals !== undefined && { externals: parent.database.externals }),
        },
        dialect: dialect.name,
        formatVersion: 3,
        lastMigrationId: id,
        lastMigrationSha256: hashMigrationPair(pair.up, pair.down),
      };
      yield* Effect.uninterruptible(
        Effect.tryPromise({
          catch: ioFailure(directory),
          try: () =>
            publishMigrationPairs(directory, {
              lock: JSON.stringify(lock, null, 2) + "\n",
              mode: "finalize",
              pair: { down: pair.down, id, up: pair.up },
            }),
        }),
      );
      return {
        lockPath: join(directory, lockName),
        migrationPath: join(directory, pairNames(id).up),
      };
    }),
  );

/**
 * ADR 0045 Decision 6: `apply` and `verify` fail while `draft.up.sql` or `draft.down.sql` exists,
 * unless the caller passes `--ignore-draft`, which skips the draft without running it. The
 * decisions file gates nothing and is not checked.
 */
export const refuseDraft = (directory: string) =>
  Effect.tryPromise({
    catch: ioFailure(directory),
    try: async () => {
      for (const name of [draftNames.up, draftNames.down]) {
        const path = join(directory, name);
        if ((await readPresent(path)) !== undefined) {
          return path;
        }
      }
      return undefined;
    },
  }).pipe(
    Effect.flatMap((path) =>
      path === undefined
        ? Effect.void
        : fail(
            `A draft exists: ${path}. Finalize or discard it, or pass --ignore-draft to skip it.`,
          ),
    ),
  );

/** Removes whichever draft files exist, under the writer lock; the paths removed. */
export const discardDraft = (directory: string) =>
  withMigrationDirectoryLock(
    directory,
    false,
    Effect.tryPromise({
      catch: ioFailure(directory),
      try: async () => {
        const removed: string[] = [];
        for (const name of Object.values(draftNames)) {
          const path = join(directory, name);
          if ((await readPresent(path)) !== undefined) {
            await removeIfPresent(path);
            removed.push(path);
          }
        }
        return removed;
      },
    }),
  );
