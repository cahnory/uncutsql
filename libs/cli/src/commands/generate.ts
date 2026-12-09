import { Console, Effect } from "effect";
import { Command, Flag } from "effect/cli";

import { resolveConfig, UsageError } from "../config.ts";
import { migrationDecisionFile, readDecisions, writeDecisions } from "../decision-file.ts";
import { generateMigration, reviewGeneratedDecisions } from "../generate.ts";
import type { ConfirmExternals, MigratedChange } from "../generate.ts";
import { reportCommand, withConversation } from "../prompts/conversation.ts";
import { confirmExternals, promptDecisions } from "../prompts/generate.ts";
import { loadConfiguredDialect, readSchemaWith } from "../schema-input.ts";
import { style } from "../terminal.ts";
import { decisionFlags, selectWriter } from "./decision-flags.ts";
import { outputDirectory, previewLines, root, schemaPath } from "./shared.ts";

const inputs = {
  ...decisionFlags,
  confirmExternals: Flag.Boolean("confirm-externals").pipe(
    Flag.withoutNegation,
    Flag.withDescription("Confirm new or changed externals before they are written to the lock."),
    Flag.withDefault(false),
  ),
  draft: Flag.Boolean("draft").pipe(
    Flag.withoutNegation,
    Flag.withDescription("Write draft.up.sql and draft.down.sql to edit, then run finalize."),
    Flag.withDefault(false),
  ),
  interactive: Flag.Boolean("interactive").pipe(
    Flag.withoutNegation,
    Flag.withDescription("Review migration choices interactively."),
    Flag.withDefault(false),
  ),
  // Positionals are consumed in declaration order.
  schema: schemaPath,
  targetDirectory: outputDirectory,
};

/** `users.age (type change, migrate)`: where the old values to carry are. */
export const describeMigrated = (migrated: MigratedChange) => {
  const { catalog, name, schema } = "enum" in migrated ? migrated.enum : migrated.table;
  const qualified = [catalog, schema, name].filter((part) => part !== undefined).join(".");
  const subject =
    "enum" in migrated
      ? `enum ${qualified} value ${JSON.stringify(migrated.value)}`
      : migrated.column === undefined
        ? `table ${qualified}`
        : `${qualified}.${migrated.column}`;
  return `${subject} (${migrated.change}, migrate)`;
};

const resolveGenerate = (input: Command.Command.Config.Infer<typeof inputs>) =>
  Effect.gen(function* () {
    const writer = yield* selectWriter(input);
    if (input.interactive && (input.decisions !== undefined || writer)) {
      return yield* new UsageError({
        message:
          "--interactive requires generate and cannot be combined with decision-file options.",
      });
    }
    const selected = yield* resolveConfig(
      { ...(yield* root), decisions: input.decisions },
      process.cwd(),
    );
    const path = input.schema ?? selected.schema;
    const directory = input.targetDirectory ?? selected.migrations ?? "migrations";
    if (!path || (path !== "-" && path.startsWith("-")) || directory.startsWith("-")) {
      return yield* new UsageError({
        message: "generate requires a schema path (or -) and an optional output directory.",
      });
    }
    if (input.interactive && path === "-") {
      return yield* new UsageError({
        message:
          "--interactive reads answers from stdin. Supply the schema as a file or directory.",
      });
    }

    const review = writer
      ? { flag: writer.flag, mode: "write" as const, path: writer.path ?? selected.decisions }
      : input.interactive
        ? { mode: "interactive" as const }
        : {
            decisions: selected.decisions,
            decisionsRequired: selected.decisionsRequired,
            mode: "read" as const,
          };
    return { directory, path, review, selected };
  });

export const generate = Command.make("generate", inputs, (input) =>
  Effect.gen(function* () {
    const { directory, path, review, selected } = yield* resolveGenerate(input);
    const dialect = yield* loadConfiguredDialect(selected);
    const { managedSchemas } = selected.config;
    const ast = yield* readSchemaWith(dialect, path, process.stdin);
    if (review.mode === "write") {
      const { fresh, generated } = yield* reviewGeneratedDecisions(
        dialect,
        ast,
        directory,
        managedSchemas,
      );
      const message = yield* writeDecisions(
        fresh,
        review.path,
        review.flag,
        migrationDecisionFile(dialect.typeChange, generated),
      );
      return yield* Console.log(message.trimEnd());
    }
    const write = <E, R>(reviewed: unknown, confirm?: ConfirmExternals<E, R>) =>
      Effect.map(
        generateMigration(
          dialect,
          ast,
          directory,
          reviewed,
          managedSchemas,
          input.confirmExternals ? () => Effect.succeed(true) : confirm,
          input.draft,
        ),
        (result) =>
          result.draftPaths
            ? [
                `${style("green", "Drafted", process.stdout)} ${result.draftPaths.join(" and ")}`,
                ...(result.migrated ?? []).map(describeMigrated),
                "Edit them, then run `uncutsql finalize` to publish the migration, or `uncutsql discard` to drop the draft.",
              ].join("\n")
            : result.migrationPath
              ? `${style("green", "Generated", process.stdout)} ${result.migrationPath}\n${style("cyan", "Updated", process.stdout)} ${result.lockPath}${previewLines(result.migrationPath, result.preview ?? [])}`
              : "No schema changes.",
      );
    yield* reportCommand(
      review.mode === "interactive" ? "Generate migration" : undefined,
      review.mode === "interactive"
        ? // One conversation, so that piped answers are read by a single reader.
          withConversation("Generation cancelled.", (ui) =>
            Effect.gen(function* () {
              const { fresh, generated } = yield* reviewGeneratedDecisions(
                dialect,
                ast,
                directory,
                managedSchemas,
              );
              const reviewed = yield* promptDecisions(
                fresh,
                dialect.supportsDropGuards === true,
                ui,
                dialect.typeChange,
                generated,
              );
              return yield* write(reviewed, (changes) => confirmExternals(changes, ui));
            }),
          )
        : Effect.flatMap(readDecisions(review, "generate"), (reviewed) => write(reviewed)),
    );
  }),
).pipe(
  Command.withDescription("Write the next migration and update the schema lock."),
  Command.withExamples([{ command: "uncutsql generate schema.sql migrations" }]),
);
