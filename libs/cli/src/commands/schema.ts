import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { preconditionMessage, replayDocuments } from "../chain.ts";
import { resolveConfig, UsageError } from "../config.ts";
import { downContext, downSkipReason } from "../down-context.ts";
import { checkSchema } from "../schema-check.ts";
import {
  InputError,
  loadConfiguredDialect,
  readSchemaWith,
  readStandaloneDown,
} from "../schema-input.ts";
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

/** ADR 0046 Decision 6: checks a down against the schema after its up; the skip reason if not. */
const checkDown = (input: Effect.Success<ReturnType<typeof resolveInput>>, source: string) =>
  Effect.gen(function* () {
    const skip = downSkipReason(input.path, source);
    if (skip !== undefined) {
      return skip;
    }
    const dialect = yield* loadConfiguredDialect(input.config);
    const context = yield* downContext(dialect, input.path, source);
    if ("skip" in context) {
      return context.skip;
    }
    const down = yield* readSchemaWith(dialect, input.path, process.stdin);
    // The preceding documents replay on their own, so a failure here is the down's.
    const files = [...context.documents, { path: input.path, sql: source }];
    yield* replayDocuments(dialect, [...context.parts, down], context.externals).pipe(
      Effect.mapError(
        (error) =>
          new InputError({ message: preconditionMessage(files, error as Error, input.path) }),
      ),
    );
    return undefined;
  });

export const check = Command.make("check", { schemaPath }, ({ schemaPath }) =>
  Effect.gen(function* () {
    const input = yield* resolveInput(schemaPath);
    const down = yield* readStandaloneDown(input.path);
    if (down === undefined) {
      yield* checkSchema(input.config, input.path);
    } else {
      const skip = yield* checkDown(input, down);
      if (skip !== undefined) {
        yield* Console.log(
          `Skipped standalone down SQL. Use uncutsql verify to check the migration pair.\nReason: ${skip}`,
        );
        return;
      }
    }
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
