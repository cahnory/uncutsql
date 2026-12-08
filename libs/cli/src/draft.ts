import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";

import { hashMigrationPair, resolveStatementDecisions } from "@uncutsql/core";
import type { DatabaseSchema, Dialect, StatementDecisions } from "@uncutsql/core";

import { ApplicationError } from "./chain.ts";
import type { DecisionWriterFlag } from "./config.ts";
import { writeDecisions } from "./decision-file.ts";
import { finalizeDecisionFile, readFinalizeDecisions } from "./finalize-decisions.ts";
import {
  fail,
  recordStatementDecisions,
  reparentDraft,
  validatePairWithQuestions,
} from "./finalize.ts";
import type { MigrationPairText } from "./finalize.ts";
import { readBaseline, withMigrationDirectoryLock } from "./generate.ts";
import { chainHeaderPattern } from "./lock.ts";
import type { SchemaLock } from "./lock.ts";
import { draftNames, pairNames } from "./migration-pair.ts";
import { publishMigrationPairs, removeIfPresent } from "./publication.ts";
import { regenerateDraft } from "./stale-draft.ts";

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

/** How finalize gets the answers to its questions (ADR 0045 Decision 5). */
export type FinalizeReview<E = never, R = never> =
  | {
      /** Asks each pending question. */
      readonly ask: (fresh: StatementDecisions) => Effect.Effect<StatementDecisions, E, R>;
      readonly mode: "interactive";
    }
  | {
      /** The file to read; `required` when the user named it, else it is read only if present. */
      readonly decisions: string;
      readonly mode: "read";
      readonly required: boolean;
    }
  | { readonly flag: DecisionWriterFlag; readonly mode: "write"; readonly path: string };

/**
 * ADR 0045 Decisions 2 to 5: turns `draft.up.sql` / `draft.down.sql` into migration `tip + 1`.
 * Reads neither schema files nor `uncutsql.decisions.json`, except that a stale draft sharing data
 * tables with the later migrations is regenerated towards `desired` (ADR 0050 Decision 5.2); the
 * replay is seeded with the parent lock's externals, which the new lock keeps unchanged. The questions about the draft's data
 * statements are answered through `review`; the answers are recorded on the decisions lines
 * before hashing. In `write` mode the questions go to a file and nothing is finalized: the result
 * is `{ message }`.
 */
export const finalizeDraft = <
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
  directory: string,
  review: FinalizeReview<E2, R2> = {
    decisions: join(directory, draftNames.decisions),
    mode: "read",
    required: false,
  },
  /** The schema sources, read as `generate` reads them; absent without a configured schema path. */
  desired?: Effect.Effect<DatabaseSchema, E3, R3>,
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
      let pair: MigrationPairText = {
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
        const draft = pair;
        const carries = dialect.carryStatements !== undefined && dialect.toDataFlow !== undefined;
        pair = yield* reparentDraft(
          dialect,
          directory,
          parent,
          draft,
          header[1]!,
          tip,
          desired && carries
            ? (stale) =>
                regenerateDraft(dialect, directory, parent.database, draft, tip, desired, stale)
            : undefined,
        );
      }
      const id = parent.lastMigrationId + 1;
      if (!Number.isSafeInteger(id)) {
        return yield* fail("Migration ID range exhausted");
      }
      // ADR 0046 Decision 2.3: an experimental dialect refuses a draft holding any data statement.
      const { found, preview, questions, target } = yield* validatePairWithQuestions(
        dialect,
        directory,
        parent,
        pair,
      );
      const [dataStatement] = dialect.experimental === true ? found : [];
      if (dataStatement !== undefined) {
        return yield* fail(
          `${dataStatement.path}: statement ${dataStatement.statement + 1}: data statements are not supported yet for ${dialect.name}`,
        );
      }
      if (review.mode === "write") {
        return {
          message: yield* writeDecisions(questions, review.path, review.flag, finalizeDecisionFile),
        };
      }
      let supplied: unknown;
      if (review.mode === "interactive") {
        supplied = questions.decisions.length ? yield* review.ask(questions) : questions;
      } else {
        supplied = yield* readFinalizeDecisions({
          decisions: review.decisions,
          decisionsRequired: review.required,
        });
      }
      const records = yield* resolveStatementDecisions(
        questions,
        supplied ?? { decisions: [] },
      ).pipe(
        Effect.mapError(
          (error) =>
            new ApplicationError({
              message: `${error.message}\nAnswer them with \`finalize --interactive\`, or write them with \`finalize --write-decisions\`, accept each, and rerun finalize.`,
            }),
        ),
      );
      pair = recordStatementDecisions(pair, records);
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
        preview,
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
