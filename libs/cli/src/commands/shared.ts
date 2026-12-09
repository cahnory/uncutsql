import { Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { resolveConfig, UsageError } from "../config.ts";

const configFlag = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.withDefault(undefined));

export const root = Command.make("uncutsql").pipe(
  Command.withSharedFlags({
    config: configFlag("config", "Read configuration from this file."),
    dialect: configFlag("dialect", "Load this SQL dialect module."),
    driver: configFlag("driver", "Load this database driver module."),
    experimentalDialect: configFlag(
      "experimental-dialect",
      "Accept the experimental dialect with this name.",
    ),
    experimentalDriver: configFlag(
      "experimental-driver",
      "Accept the experimental driver with this name.",
    ),
    migrations: configFlag("migrations", "Directory containing migrations and the schema lock."),
    schema: configFlag("schema", "Read the schema from a file, directory, or stdin (-)."),
  }),
);

export const outputDirectory = Argument.String("output-dir").pipe(
  Argument.withDescription("Override the configured migrations directory."),
  Argument.withDefault(undefined),
);

export const schemaPath = Argument.String("schema-path").pipe(
  Argument.withDescription("Read SQL from a file, directory, or stdin (-)."),
  Argument.withDefault(undefined),
);

/** The configuration and the migration directory a command works on; `message` is the usage error. */
export const migrationDirectory = (outputDirectory: string | undefined, message: string) =>
  Effect.gen(function* () {
    const config = yield* resolveConfig(yield* root, process.cwd());
    const directory = outputDirectory ?? config.migrations ?? "migrations";
    if (directory.startsWith("-")) {
      return yield* new UsageError({ message });
    }
    return { config, directory };
  });
