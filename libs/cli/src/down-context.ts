import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { Effect, Result } from "effect";

import type { DatabaseSchema, Dialect } from "@uncutsql/core";

import { ApplicationError, loadRange, replayChain, replayFile } from "./chain.ts";
import type { ReplayFile } from "./chain.ts";
import { readBaseline } from "./generate.ts";
import { draftNames, pairNames, parseDown } from "./migration-pair.ts";

/** Where a `*.down.sql` file stands (ADR 0046 Decision 6): analyzable, or skipped and why. */
export type DownContext<Ast> =
  | {
      /** The chain through the matching up, one document per file, in replay order. */
      readonly documents: readonly ReplayFile[];
      /** Seeds the replay of the documents and the down. */
      readonly externals: DatabaseSchema["externals"];
      /** The parsed documents. */
      readonly parts: readonly Ast[];
    }
  | { readonly skip: string };

/** The migration ID of a down's name, `"draft"`, or `undefined` for any other name. */
const downTarget = (name: string) => {
  if (name === draftNames.down) {
    return "draft";
  }
  const id = Number(/^([0-9]+)\.down\.sql$/.exec(name)?.[1]);
  return Number.isSafeInteger(id) && id > 0 && pairNames(id).down === name ? id : undefined;
};

/** Why a down is skipped whatever its migrations hold; needs no dialect. */
export const downSkipReason = (path: string, source: string): string | undefined => {
  const name = basename(path);
  if (name.startsWith("baseline-")) {
    return "a baseline down is not analyzed";
  }
  if (downTarget(name) === undefined) {
    return `${name} is neither a numbered migration down nor ${draftNames.down}`;
  }
  // A down still to be written is analyzable: it has a post-up schema like any other.
  if (!source.trim()) {
    return undefined;
  }
  try {
    const down = parseDown(source);
    return "reason" in down ? `the down is unavailable: ${down.reason}` : undefined;
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
};

/**
 * ADR 0046 Decision 6: the documents that precede the down file at `path`, whose text is `source`:
 * the chain through the up of the same number, or the whole chain and `draft.up.sql`. They are
 * returned only when they parse and replay; any failure is the skip reason.
 */
export const downContext = <Ast, Plan, E extends Error, R>(
  dialect: Dialect<Ast, Plan, E, R>,
  path: string,
  source: string,
): Effect.Effect<DownContext<Ast>, never, R> =>
  Effect.gen(function* () {
    const skip = downSkipReason(path, source);
    if (skip !== undefined) {
      return { skip };
    }
    const directory = dirname(path);
    const target = downTarget(basename(path))!;
    // Checks the listing too: a missing up, or a number the lock does not hold, fails here.
    const parent = yield* readBaseline(directory, dialect);
    const documents: ReplayFile[] =
      "formatVersion" in parent
        ? (yield* loadRange(
            directory,
            parent,
            { id: 0, sha256: null },
            "verify",
            target === "draft" ? parent.lastMigrationId : target,
          )).map((file) => replayFile(directory, file))
        : [];
    if (target === "draft") {
      const upPath = join(directory, draftNames.up);
      const sql = yield* Effect.tryPromise({
        catch: (cause) =>
          new ApplicationError({
            message: `${upPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
        try: () => readFile(upPath, "utf8"),
      });
      documents.push({ path: upPath, sql });
    }
    const externals = parent.database.externals;
    const { parts } = yield* replayChain(directory, documents, dialect, externals, true);
    return { documents, externals, parts };
  }).pipe(
    Effect.result,
    Effect.map(
      Result.match({
        onFailure: (error): DownContext<Ast> => ({ skip: error.message }),
        onSuccess: (context): DownContext<Ast> => context,
      }),
    ),
  );
