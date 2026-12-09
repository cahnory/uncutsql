import { join, resolve } from "node:path";

import { Console, Effect } from "effect";
import { Command, Flag } from "effect/cli";

import { UsageError } from "../config.ts";
import { finalizeDraft } from "../draft.ts";
import type { FinalizeReview } from "../draft.ts";
import { draftNames } from "../migration-pair.ts";
import { reportCommand, withConversation } from "../prompts/conversation.ts";
import { promptStatementDecisions } from "../prompts/finalize.ts";
import { loadConfiguredDialect, readSchemaWith, toDesiredSchema } from "../schema-input.ts";
import { style } from "../terminal.ts";
import { decisionFlags, selectWriter } from "./decision-flags.ts";
import { migrationDirectory, outputDirectory, previewLines } from "./shared.ts";

const inputs = {
  ...decisionFlags,
  interactive: Flag.Boolean("interactive").pipe(
    Flag.withoutNegation,
    Flag.withDescription("Ask each question about the draft's statements interactively."),
    Flag.withDefault(false),
  ),
  outputDirectory,
};

export const finalize = Command.make("finalize", inputs, (input) =>
  Effect.gen(function* () {
    const writer = yield* selectWriter(input);
    if (input.interactive && (input.decisions !== undefined || writer)) {
      return yield* new UsageError({
        message:
          "--interactive requires finalize and cannot be combined with decision-file options.",
      });
    }
    const { config, directory } = yield* migrationDirectory(
      input.outputDirectory,
      "finalize accepts an optional migration directory.",
    );
    const dialect = yield* loadConfiguredDialect(config);
    const { schema } = config;
    // Read only for a stale draft that has to be regenerated.
    const desired =
      schema === undefined || schema === "-"
        ? undefined
        : Effect.flatMap(readSchemaWith(dialect, schema, process.stdin), (ast) =>
            toDesiredSchema(dialect, ast, config.config.managedSchemas),
          );
    const run = <E = never, R = never>(review?: FinalizeReview<E, R>) =>
      Effect.map(finalizeDraft(dialect, directory, review, desired), (result) =>
        "message" in result
          ? result.message
          : `${style("green", "Finalized", process.stdout)} ${result.migrationPath}\n${style("cyan", "Updated", process.stdout)} ${result.lockPath}${previewLines(result.migrationPath, result.preview)}`,
      );
    if (writer) {
      return yield* Console.log(
        (yield* run({
          flag: writer.flag,
          mode: "write",
          path: writer.path ?? join(directory, draftNames.decisions),
        })).trimEnd(),
      );
    }
    yield* reportCommand(
      input.interactive ? "Finalize draft" : undefined,
      input.interactive
        ? // One conversation, so that piped answers are read by a single reader.
          withConversation("Finalize cancelled.", (ui) =>
            run({ ask: (fresh) => promptStatementDecisions(fresh, ui), mode: "interactive" }),
          )
        : run(
            input.decisions === undefined
              ? undefined
              : { decisions: resolve(input.decisions), mode: "read", required: true },
          ),
    );
  }),
).pipe(
  Command.withDescription(
    "Check the draft, ask about its data statements, publish it as the next migration and update the lock.",
  ),
  Command.withExamples([
    { command: "uncutsql finalize migrations" },
    { command: "uncutsql finalize --interactive" },
    { command: "uncutsql finalize --write-decisions" },
  ]),
);
