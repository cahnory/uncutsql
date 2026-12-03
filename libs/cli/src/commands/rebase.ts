import { Effect } from "effect";
import { Command, Flag } from "effect/cli";

import { resolveConfig, UsageError } from "../config.ts";
import type { ConfirmExternals } from "../generate.ts";
import { reportCommand, withConversation } from "../prompts/conversation.ts";
import { confirmExternals } from "../prompts/generate.ts";
import { rebaseGenerated } from "../rebase.ts";
import type { RebaseResult } from "../rebase.ts";
import { loadConfiguredDialect, readSchemaWith } from "../schema-input.ts";
import { style } from "../terminal.ts";
import { outputDirectory, root, schemaPath } from "./shared.ts";

const inputs = {
  confirmExternals: Flag.Boolean("confirm-externals").pipe(
    Flag.withoutNegation,
    Flag.withDescription("Confirm new or changed externals before they are written to the lock."),
    Flag.withDefault(false),
  ),
  interactive: Flag.Boolean("interactive").pipe(
    Flag.withoutNegation,
    Flag.withDescription("Confirm externals interactively."),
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
  const { copied, kept, lockPath } = result;
  if (lockPath === undefined) {
    return `Nothing to rebase: ${onto} is a prefix of ${directory}. Nothing changed.`;
  }
  const range = copied.length > 1 ? `${copied[0]}–${copied.at(-1)}` : copied[0];
  return [
    ...(range === undefined
      ? []
      : [`${style("green", "Copied", process.stdout)} ${range} from ${onto}`]),
    ...kept.map(({ from, to }) => `${style("green", "Kept", process.stdout)} ${from} as ${to}`),
    `${style("cyan", "Updated", process.stdout)} ${lockPath}`,
  ].join("\n");
};

export const rebase = Command.make("rebase", inputs, (input) =>
  Effect.gen(function* () {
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
    const run = <E = never, R = never>(confirm?: ConfirmExternals<E, R>) =>
      Effect.map(
        rebaseGenerated(
          dialect,
          ast,
          directory,
          onto,
          selected.config.managedSchemas,
          input.confirmExternals ? () => Effect.succeed(true) : confirm,
        ),
        (result) => describeResult(result, directory, onto),
      );
    yield* reportCommand(
      input.interactive ? "Rebase migrations" : undefined,
      input.interactive
        ? withConversation("Rebase cancelled.", (ui) =>
            run((changes) => confirmExternals(changes, ui)),
          )
        : run(),
    );
  }),
).pipe(
  Command.withDescription(
    "Replay this branch's migrations after another chain. Only for migrations that no shared database has applied.",
  ),
  Command.withExamples([{ command: "uncutsql rebase --onto ../target/migrations" }]),
);
