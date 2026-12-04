import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { verifyGenerated } from "../apply.ts";
import { resolveConfig, UsageError } from "../config.ts";
import { loadConfiguredDialect, readSchemaWith } from "../schema-input.ts";
import { style } from "../terminal.ts";
import { outputDirectory, root } from "./shared.ts";

export const verify = Command.make("verify", { outputDirectory }, ({ outputDirectory }) =>
  Effect.gen(function* () {
    const config = yield* resolveConfig(yield* root, process.cwd());
    const directory = outputDirectory ?? config.migrations ?? "migrations";
    if (directory.startsWith("-")) {
      return yield* new UsageError({ message: "verify accepts an optional migration directory." });
    }
    const dialect = yield* loadConfiguredDialect(config);
    const schema =
      dialect.supportsExternals && config.schema !== undefined
        ? yield* readSchemaWith(dialect, config.schema, process.stdin)
        : undefined;
    const { count, warning } = yield* verifyGenerated(directory, dialect, schema);
    if (warning !== undefined) {
      yield* Console.error(`${style("bold", "Warning:")} ${warning}`);
    }
    yield* Console.log(`Verified ${count} migration(s).`);
  }),
).pipe(
  Command.withDescription("Verify the migration chain, the lock and the replayed schema."),
  Command.withExamples([{ command: "uncutsql verify migrations" }]),
);
