import { Console, Effect, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { changedExternals, formatExtractOmissions } from "@uncutsql/core";
import type { ExtractedPart } from "@uncutsql/core";

import { adoptGenerated, applyGenerated } from "../apply.ts";
import { compactGenerated } from "../compact.ts";
import { resolveConfig, UsageError } from "../config.ts";
import { refuseDraft } from "../draft.ts";
import { writeExtractedSchema } from "../extract.ts";
import { baselinePairNames, pairNames } from "../migration-pair.ts";
import { loadDriver } from "../plugins.ts";
import { confirmCompaction } from "../prompts/compact.ts";
import { reportCommand } from "../prompts/conversation.ts";
import { InputError, loadConfiguredDialect } from "../schema-input.ts";
import { style } from "../terminal.ts";
import { migrationDirectory, outputDirectory, root } from "./shared.ts";

const databaseTarget = Argument.String("database-target").pipe(
  Argument.withDescription("Database target to open with the selected driver."),
  Argument.withSchema(
    Schema.String.check(Schema.isPattern(/^[^-]/, { expected: "a database target" })),
  ),
);
const migrationNumber = Argument.String("N").pipe(
  Argument.withDescription("Migration number in the existing history."),
  Argument.withSchema(
    Schema.String.check(Schema.isPattern(/^\d+$/, { expected: "a decimal migration number" })),
  ),
  Argument.map(Number),
  Argument.withSchema(Schema.Int),
);

const replayDatabase = Flag.String("replay-database").pipe(
  Flag.withDescription(
    "Replay migrations in this empty database, for drivers that replay in a database.",
  ),
  Flag.withDefault(undefined),
);

const migrationContext = (outputDirectory: string | undefined) =>
  Effect.gen(function* () {
    const { config, directory } = yield* migrationDirectory(
      outputDirectory,
      "Expected a migration directory.",
    );
    const driver = yield* loadDriver(config.driver);
    return { config, directory, driver };
  });

const ignoreDraft = Flag.Boolean("ignore-draft").pipe(
  Flag.withoutNegation,
  Flag.withDescription("Skip a draft in the migrations directory instead of refusing to apply."),
  Flag.withDefault(false),
);

const executionInputs = { databaseTarget, outputDirectory };
const applyInputs = { ...executionInputs, ignoreDraft };
type ExecutionArguments = Command.Command.Config.Infer<typeof executionInputs> & {
  readonly ignoreDraft?: boolean;
};
const execute =
  (direction: "up" | "down") =>
  ({ databaseTarget, ignoreDraft = false, outputDirectory }: ExecutionArguments) =>
    Effect.gen(function* () {
      const { config, directory, driver } = yield* migrationContext(outputDirectory);
      if (direction === "up" && !ignoreDraft) {
        yield* refuseDraft(directory);
      }
      const result = yield* applyGenerated(driver, databaseTarget, directory, direction, {
        dialect: loadConfiguredDialect(config),
        onLockWait: (message) =>
          Console.error(`${message}\nNothing is applied while waiting; press Ctrl-C to stop.`),
        onWarning: (warning) => Console.error(`${style("bold", "Warning:")} ${warning}`),
      });
      if (direction === "down") {
        return yield* Console.log(
          result.rolledBackId === undefined
            ? "No applied migrations."
            : `Rolled back ${pairNames(result.rolledBackId).down}.`,
        );
      }
      const files = result.appliedIds.map((id) =>
        id === result.baselineId ? baselinePairNames(id).up : pairNames(id).up,
      );
      yield* Console.log(files.length ? `Applied ${files.join(", ")}.` : "Database is up to date.");
    });

const applyPending = execute("up");
const applyDescription = "Apply pending files to a database and record applied history.";
export const apply = Command.make("apply", applyInputs, applyPending).pipe(
  Command.withDescription(applyDescription),
  Command.withExamples([{ command: "uncutsql apply project.sqlite" }]),
);
export const up = Command.make("up", applyInputs, applyPending).pipe(
  Command.withDescription(applyDescription),
  Command.withExamples([{ command: "uncutsql up project.sqlite" }]),
);
export const down = Command.make("down", executionInputs, execute("down")).pipe(
  Command.withDescription("Roll back the most recently applied migration."),
  Command.withExamples([{ command: "uncutsql down project.sqlite" }]),
);

export const adopt = Command.make(
  "adopt",
  {
    confirmData: Flag.Boolean("confirm-data").pipe(
      Flag.withoutNegation,
      Flag.withDescription(
        "Confirm the database already holds the data effects of migrations that hold authored data statements.",
      ),
      Flag.withDefault(false),
    ),
    databaseTarget,
    migrationNumber,
    outputDirectory,
    replayDatabase,
  },
  ({ confirmData, databaseTarget, migrationNumber, outputDirectory, replayDatabase }) =>
    Effect.gen(function* () {
      const { config, directory, driver } = yield* migrationContext(outputDirectory);
      // Without the flag, adopt needs the data statements of the range (ADR 0046 Decision 7.3).
      const dataDialect = confirmData ? undefined : yield* loadConfiguredDialect(config);
      yield* adoptGenerated(
        driver,
        databaseTarget,
        directory,
        migrationNumber,
        replayDatabase,
        dataDialect,
      );
      yield* Console.log(`Initialized database history through migration ${migrationNumber}.`);
    }),
).pipe(
  Command.withDescription(
    "Verify an existing database at migration N and initialize its migration history.",
  ),
  Command.withExamples([{ command: "uncutsql adopt project.sqlite 2" }]),
);

export const compact = Command.make(
  "compact",
  {
    migrationNumber,
    outputDirectory,
    replayDatabase,
    yes: Flag.Boolean("yes").pipe(
      Flag.withoutNegation,
      Flag.withDescription("Confirm deletion of the superseded migration files."),
      Flag.withDefault(false),
    ),
  },
  ({ migrationNumber, outputDirectory, replayDatabase, yes }) =>
    Effect.gen(function* () {
      const { directory, driver } = yield* migrationContext(outputDirectory);
      yield* reportCommand(
        yes ? undefined : "Compact migrations",
        Effect.map(
          compactGenerated(
            driver,
            directory,
            migrationNumber,
            yes ? () => Effect.succeed(true) : confirmCompaction,
            replayDatabase,
          ),
          (done) =>
            done ? `Compacted migrations 1 through ${migrationNumber}.` : "Compaction cancelled.",
        ),
      );
    }),
).pipe(
  Command.withDescription("Replace migrations 1 through N with a baseline."),
  Command.withExamples([{ command: "uncutsql compact 3" }]),
);

const extractedMessage = (path: string, parts: number, adoptable: boolean) => {
  if (!parts) {
    return `Extracted empty schema to ${path}.`;
  }
  return adoptable
    ? `Extracted schema to ${path}.\nFor an untracked database, generate the first migration from this schema, then run adopt at migration 1. If migrations already exist, use adopt with the matching migration number.`
    : `Extracted schema to ${path}. This driver cannot adopt an existing database yet: generate migrations from this schema and apply them to a new database; applying them to this database is not supported.`;
};

const externalsNote =
  "The schema declares externals: the first generate from it needs --confirm-externals, or a confirmation under --interactive.";

/**
 * Whether the dialect reads externals in the extracted parts. Only the message depends on it, so
 * `false` also when no dialect is configured or it cannot read them: extraction has succeeded.
 */
const declaresExternals = (
  config: Parameters<typeof loadConfiguredDialect>[0],
  parts: readonly ExtractedPart[],
) =>
  Effect.gen(function* () {
    if (!parts.length) {
      return false;
    }
    const dialect = yield* loadConfiguredDialect(config);
    const documents = yield* Effect.forEach(parts, (part) => dialect.parse(part.sql));
    const ast = documents.length > 1 ? dialect.combineSchemas!(documents) : documents[0]!;
    const { externals } = yield* dialect.toDatabaseSchema(ast, "after");
    return changedExternals(undefined, externals).length > 0;
  }).pipe(Effect.catchCause(() => Effect.succeed(false)));

export const extract = Command.make(
  "extract",
  {
    allowOmissions: Flag.Boolean("allow-omissions").pipe(
      Flag.withoutNegation,
      Flag.withDescription("Write the schema without the objects that cannot be extracted."),
      Flag.withDefault(false),
    ),
    databaseTarget,
    destination: Argument.String("schema-path").pipe(
      Argument.withDescription("Write the schema to a file, directory, or stdout (-)."),
      Argument.withDefault(undefined),
    ),
  },
  ({ allowOmissions, databaseTarget, destination }) =>
    Effect.gen(function* () {
      const config = yield* resolveConfig(yield* root, process.cwd());
      const path = destination ?? config.schema ?? "-";
      if (path !== "-" && path.startsWith("-")) {
        return yield* new UsageError({ message: "Expected a schema destination or - for stdout." });
      }
      const { managedSchemas } = config.config;
      if (managedSchemas !== undefined) {
        yield* loadConfiguredDialect(config);
      }
      const driver = yield* loadDriver(config.driver);
      if (!driver.extract) {
        return yield* new InputError({ message: "Driver does not support schema extraction." });
      }
      const {
        notes = [],
        omitted,
        parts,
      } = yield* driver.extract(
        databaseTarget,
        managedSchemas === undefined ? {} : { managedSchemas },
      );
      const lines = formatExtractOmissions(omitted).join("\n");
      if (omitted.length && !allowOmissions) {
        return yield* new InputError({
          message: `Cannot extract ${omitted.length} objects:\n${lines}\nRun again with --allow-omissions to write the schema without them.`,
        });
      }
      if (path !== "-") {
        yield* Effect.tryPromise({
          catch: (cause) => new InputError({ message: String(cause) }),
          try: () => writeExtractedSchema(databaseTarget, path, parts),
        });
      } else {
        process.stdout.write(parts.map((part) => part.sql).join("\n"));
      }
      if (omitted.length) {
        yield* Console.error(`Omitted ${omitted.length} objects:\n${lines}`);
      }
      if (path !== "-") {
        yield* Console.log(extractedMessage(path, parts.length, driver.adopt !== undefined));
      }
      const declared = yield* declaresExternals(config, parts);
      // Stdout holds only SQL when it is the destination.
      for (const note of declared ? [...notes, externalsNote] : notes) {
        yield* path === "-" ? Console.error(note) : Console.log(note);
      }
    }),
).pipe(
  Command.withDescription("Export the database schema to a file, directory, or stdout."),
  Command.withExamples([{ command: "uncutsql extract project.sqlite -" }]),
);
