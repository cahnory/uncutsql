import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { resolveConfig, UsageError } from "../config.ts";
import { loadConfiguredDialect, readSchemaWith, skipStandaloneDown } from "../schema-input.ts";
import { root, schemaPath } from "./shared.ts";

const resolveInput = (path: string | undefined) =>
  Effect.gen(function* () {
    if (path?.startsWith("-") && path !== "-") {
      return yield* new UsageError({ message: "Expected a schema path or - for stdin." });
    }
    const config = yield* resolveConfig(yield* root, process.cwd());
    return { config, path: path ?? config.schema ?? "-" };
  });

const readInput = ({ config, path }: Effect.Success<ReturnType<typeof resolveInput>>) =>
  Effect.gen(function* () {
    const dialect = yield* loadConfiguredDialect(config);
    const statements = yield* readSchemaWith(dialect, path, process.stdin);
    return { dialect, statements };
  });

export const check = Command.make("check", { schemaPath }, ({ schemaPath }) =>
  Effect.gen(function* () {
    const input = yield* resolveInput(schemaPath);
    if (yield* skipStandaloneDown(input.path)) {
      yield* Console.log(
        "Skipped standalone down SQL. Use uncutsql verify to check the migration pair.",
      );
      return;
    }
    yield* readInput(input);
    yield* Console.log("Valid supported SQL syntax.");
  }),
).pipe(
  Command.withDescription("Validate syntax supported by the selected dialect."),
  Command.withExamples([{ command: "uncutsql check schema.sql" }]),
);

export const format = Command.make("format", { schemaPath }, ({ schemaPath }) =>
  Effect.gen(function* () {
    const { dialect, statements } = yield* readInput(yield* resolveInput(schemaPath));
    const sql = yield* dialect.format(statements);
    if (sql.length) {
      yield* Console.log(sql);
    }
  }),
).pipe(
  Command.withDescription("Print canonical SQL to stdout."),
  Command.withExamples([{ command: "uncutsql format -" }]),
);
