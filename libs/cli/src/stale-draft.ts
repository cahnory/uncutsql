// ADR 0050 Decision 5.2 and encodings h and i: a stale draft holding data statements is regenerated
// over the tip, carrying its authored statements as `rebase`'s `regenerate` does. Nothing is written
// here: finalize checks and publishes the returned pair as any draft.
import { basename } from "node:path";

import { Effect, Result } from "effect";

import { diffStructures, hashMigrationPair, MigrationDecisionError } from "@uncutsql/core";
import type { DatabaseSchema, Dialect } from "@uncutsql/core";

import { ApplicationError, describeChanges, replayChain } from "./chain.ts";
import type { ReplayFile } from "./chain.ts";
import { checkMetadata, fail, holdsStatements, noStatements } from "./finalize.ts";
import type { MigrationPairText } from "./finalize.ts";
import { recordReplayedTarget } from "./generate.ts";
import { lineJson, parseDown, upDecisionsJson } from "./migration-pair.ts";
import { carryInto } from "./rebase-carried.ts";
import { authoredOf, regeneration, settleCarried } from "./rebase.ts";
import { renderMigrationFile } from "./workflow.ts";

const byHand =
  "Discard the draft and run `generate --draft`, then carry its data statements over by hand.";

export const regenerateDraft = <Ast, Plan, E extends Error, R, E2, R2>(
  dialect: Dialect<Ast, Plan, E, R>,
  directory: string,
  /** The parent lock's schema, which finalize checks the pair against. */
  parent: DatabaseSchema,
  pair: MigrationPairText,
  tip: string,
  /** The schema sources, read as `generate` reads them. */
  desired: Effect.Effect<DatabaseSchema, E2, R2>,
  {
    files,
    position,
  }: {
    readonly files: readonly ReplayFile[];
    readonly position: number;
  },
) =>
  Effect.gen(function* () {
    const metadata = checkMetadata(pair);
    if (metadata !== undefined) {
      return yield* fail(metadata);
    }
    const parsedDown = parseDown(pair.down);
    if (Result.isFailure(parsedDown)) {
      return yield* fail(`${pair.downPath}: ${parsedDown.failure}`);
    }
    const down = parsedDown.success;
    const upJson = upDecisionsJson(pair.up);
    const line = upJson === undefined ? undefined : lineJson(upJson);
    if (upJson !== undefined && (typeof line !== "object" || line === null)) {
      return yield* fail(`${pair.upPath}: line 2: the decisions line is not valid JSON`);
    }
    // Regenerating would drop these lines unread.
    if (holdsStatements(line)) {
      return yield* fail(`${pair.upPath}: line 2: ${noStatements}`);
    }
    if ("sql" in down && down.decisions && holdsStatements(lineJson(down.decisions))) {
      return yield* fail(`${pair.downPath}: line 1: ${noStatements}`);
    }

    const externals = parent.externals;
    const draft = {
      down: pair.down,
      name: basename(pair.upPath),
      sha256: hashMigrationPair(pair.up, pair.down),
      sql: pair.up,
    };
    const sides = yield* authoredOf(
      dialect,
      {
        directory,
        files: [
          ...files
            .slice(0, position)
            .map(({ path, sql }) => ({ down: "", name: basename(path), sha256: "", sql })),
          draft,
        ],
        lock: { database: parent },
      },
      position,
      { edits: [], sql: pair.up },
    );

    const { replayed: before } = yield* replayChain(directory, files, dialect, externals, true);
    const schemas = yield* regeneration(dialect, before!, yield* desired);
    if (!schemas.diff.changes.length && !sides.length) {
      return yield* fail(
        `${pair.upPath}: stale draft: the latest migration already gives the schema sources, and the draft holds no data statement to carry. Discard the draft.`,
      );
    }
    // The line's snapshots are of the draft's own parent and target; its answers are validated
    // against the questions of the new ones.
    const supplied = line && { ...line, after: schemas.after, before: schemas.before };
    const rendered = yield* renderMigrationFile(
      dialect,
      schemas,
      tip,
      supplied,
      sides.length > 0,
    ).pipe(
      Effect.mapError((error) => {
        if (!(error instanceof MigrationDecisionError)) {
          return error;
        }
        const answered = new Set(
          (line as { decisions?: { id?: unknown }[] } | undefined)?.decisions?.map(({ id }) => id),
        );
        return new ApplicationError({
          message: [
            `${pair.upPath}: stale draft: the answers of its decisions line do not settle the regenerated migration: ${error.message}`,
            ...error.pending.decisions
              .filter(({ id }) => !answered.has(id))
              .map(({ id, question }) => `${id}: ${question}`),
            byHand,
          ].join("\n"),
        });
      }),
    );
    if (!rendered.up.trim()) {
      return yield* fail("The dialect returned empty SQL for a nonempty schema diff");
    }

    const renderedDown = parseDown(rendered.down);
    if (Result.isFailure(renderedDown)) {
      return yield* fail(`${pair.downPath}: ${renderedDown.failure}`);
    }
    const reversible = "sql" in renderedDown.success;
    const { carry, decisions } = yield* settleCarried(
      dialect,
      directory,
      files,
      position,
      externals,
      sides,
      // No question is answered here, so no down converts a column back plainly.
      () =>
        Effect.succeed({
          after: { ...schemas.after, ...(externals && { externals }) },
          before: schemas.before,
          chain: files,
          down: reversible ? { path: pair.downPath, sql: rendered.down } : undefined,
          up: { path: pair.upPath, sql: rendered.up },
        }),
      // There is no decision document: every question stays pending.
      (question) => Effect.succeed(question.resolution),
      true,
    );
    if (decisions.length) {
      return yield* fail(
        [
          `${pair.upPath}: stale draft: its data statements cannot be carried onto the latest migration as they are:`,
          ...decisions.map(({ message }) => message),
          byHand,
        ].join("\n"),
      );
    }

    let { down: downSql, up } = rendered;
    if (sides.length) {
      up = yield* carryInto(dialect, up, carry.up);
      if (reversible) {
        downSql = yield* carryInto(dialect, downSql, carry.down);
      }
    }
    const { replayed } = yield* replayChain(
      directory,
      [...files, { path: pair.upPath, sql: up }],
      dialect,
      externals,
      true,
    );
    const left = yield* diffStructures(dialect, replayed!, schemas.after);
    if (left.changes.length) {
      return yield* fail(
        `${pair.upPath}: the regenerated draft does not give the schema sources: ${describeChanges(left)}`,
      );
    }
    return {
      ...pair,
      down: downSql,
      up: recordReplayedTarget(up, replayed!, parent),
    } satisfies MigrationPairText;
  });
