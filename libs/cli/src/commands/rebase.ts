import { join, resolve } from "node:path";

import { Console, Effect } from "effect";
import { Command, Flag } from "effect/cli";

import { resolveConfig, UsageError } from "../config.ts";
import type { DecisionWriterFlag } from "../config.ts";
import { readDecisions, writeDecisions } from "../decision-file.ts";
import type { ConfirmExternals } from "../generate.ts";
import { reportCommand, withConversation } from "../prompts/conversation.ts";
import { confirmExternals, promptDecisions } from "../prompts/generate.ts";
import { promptRebaseDecision } from "../prompts/rebase.ts";
import type { RebaseDecisions } from "../rebase-decisions.ts";
import { prepareRebaseDecisions, rebaseGenerated } from "../rebase.ts";
import type { RebaseAnswers, RebaseResult } from "../rebase.ts";
import { loadConfiguredDialect, readSchemaWith } from "../schema-input.ts";
import { style } from "../terminal.ts";
import { decisionFlags, selectWriter } from "./decision-flags.ts";
import { outputDirectory, root, schemaPath } from "./shared.ts";

const inputs = {
  ...decisionFlags,
  confirmExternals: Flag.Boolean("confirm-externals").pipe(
    Flag.withoutNegation,
    Flag.withDescription("Confirm new or changed externals before they are written to the lock."),
    Flag.withDefault(false),
  ),
  interactive: Flag.Boolean("interactive").pipe(
    Flag.withoutNegation,
    Flag.withDescription("Answer rebase failures and confirm externals interactively."),
    Flag.withDefault(false),
  ),
  onto: Flag.String("onto").pipe(
    Flag.withDescription("Migrations directory of the target chain, with its lock."),
  ),
  // Positionals are consumed in declaration order.
  schema: schemaPath,
  targetDirectory: outputDirectory,
};

const describeResult = (result: RebaseResult, directory: string, onto: string) => {
  const { copied, edited, kept, lockPath, regenerated } = result;
  if (lockPath === undefined) {
    return `Nothing to rebase: ${onto} is a prefix of ${directory}. Nothing changed.`;
  }
  const span = (names: readonly string[]) =>
    names.length > 1 ? `${names[0]}–${names.at(-1)}` : names[0];
  const range = span(copied);
  const statements = (verb: string, numbers: readonly number[]) =>
    numbers.length
      ? [`${verb} statement${numbers.length > 1 ? "s" : ""} ${numbers.join(", ")}`]
      : [];
  // The generated migration follows every kept and edited one.
  const replaced =
    regenerated === undefined
      ? []
      : [
          regenerated.to === undefined
            ? `${style("yellow", "Removed", process.stdout)} ${span(regenerated.from)}: no change is left to generate`
            : `${style("yellow", "Regenerated", process.stdout)} ${span(regenerated.from)} as ${regenerated.to}`,
          ...regenerated.carried.map(
            ({ from, statements: numbers }) =>
              `${statements(style("green", "Carried", process.stdout), numbers)[0]} of ${from}`,
          ),
        ];
  const migrations = [
    ...kept.map(({ from, to }) => ({
      line: `${style("green", "Kept", process.stdout)} ${from} as ${to}`,
      to,
    })),
    ...edited.map(({ from, retargeted, skipped, to }) => ({
      line: `${style("yellow", "Edited", process.stdout)} ${from} as ${to}: ${[...statements("skipped", skipped), ...statements("retargeted", retargeted)].join(", ")}`,
      to,
    })),
  ].sort((a, b) => a.to.localeCompare(b.to, "en", { numeric: true }));
  return [
    ...(range === undefined
      ? []
      : [`${style("green", "Copied", process.stdout)} ${range} from ${onto}`]),
    ...migrations.map(({ line }) => line),
    ...replaced,
    `${style("cyan", "Updated", process.stdout)} ${lockPath}`,
  ].join("\n");
};

const rebaseDecisionFile = <E extends Error, R>(
  merge: (previous: unknown) => Effect.Effect<RebaseDecisions, E, R>,
) => ({
  merge: (_fresh: RebaseDecisions, previous: unknown) => merge(previous),
  schema: "rebase.schema.json",
  written: (_document: RebaseDecisions, path: string, flag: DecisionWriterFlag) =>
    `Wrote ${path}. Review pending resolutions. After choosing regenerate, run --merge-decisions with the same path to review its migration decisions. When all choices are complete, rerun with --decisions ${path} instead of ${flag}.\n`,
});

export const rebase = Command.make("rebase", inputs, (input) =>
  Effect.gen(function* () {
    const writer = yield* selectWriter(input);
    if (input.interactive && (input.decisions !== undefined || writer)) {
      return yield* new UsageError({
        message: "--interactive cannot be combined with decision-file options.",
      });
    }
    const selected = yield* resolveConfig(yield* root, process.cwd());
    const path = input.schema ?? selected.schema;
    const directory = input.targetDirectory ?? selected.migrations ?? "migrations";
    const { onto } = input;
    if (
      !path ||
      (path !== "-" && path.startsWith("-")) ||
      directory.startsWith("-") ||
      onto.startsWith("-")
    ) {
      return yield* new UsageError({
        message:
          "rebase requires --onto <directory>, a schema path (or -) and an optional migrations directory.",
      });
    }
    if (input.interactive && path === "-") {
      return yield* new UsageError({
        message:
          "--interactive reads answers from stdin. Supply the schema as a file or directory.",
      });
    }
    const dialect = yield* loadConfiguredDialect(selected);
    const ast = yield* readSchemaWith(dialect, path, process.stdin);
    const { managedSchemas } = selected.config;
    if (writer) {
      const prepare = (previous?: unknown) =>
        prepareRebaseDecisions(dialect, ast, directory, onto, managedSchemas, previous);
      const message = yield* writeDecisions(
        yield* prepare(),
        writer.path ?? join(selected.directory, "uncutsql.rebase.json"),
        writer.flag,
        rebaseDecisionFile(prepare),
      );
      return yield* Console.log(message.trimEnd());
    }
    const run = <E = never, R = never, E2 = never, R2 = never>(
      confirm?: ConfirmExternals<E, R>,
      answers?: RebaseAnswers<E2, R2>,
    ) =>
      Effect.map(
        rebaseGenerated(
          dialect,
          ast,
          directory,
          onto,
          managedSchemas,
          input.confirmExternals ? () => Effect.succeed(true) : confirm,
          answers,
        ),
        (result) => describeResult(result, directory, onto),
      );
    const file = input.decisions;
    yield* reportCommand(
      input.interactive ? "Rebase migrations" : undefined,
      input.interactive
        ? // One conversation, so that piped answers are read by a single reader.
          withConversation("Rebase cancelled.", (ui) =>
            run((changes) => confirmExternals(changes, ui), {
              ask: (failure, finding) =>
                promptRebaseDecision(failure, dialect.editStatements !== undefined, ui, finding),
              askMigration: (fresh) =>
                promptDecisions(fresh, dialect.supportsDropGuards === true, ui, dialect.typeChange),
            }),
          )
        : file === undefined
          ? run()
          : Effect.flatMap(
              readDecisions({ decisions: resolve(file), decisionsRequired: true }),
              (decisions) => run(undefined, { decisions, path: file }),
            ),
    );
  }),
).pipe(
  Command.withDescription(
    "Replay this branch's migrations after another chain. Only for migrations that no shared database has applied.",
  ),
  Command.withExamples([{ command: "uncutsql rebase --onto ../target/migrations" }]),
);
