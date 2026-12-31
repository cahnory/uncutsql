import { Effect, Result } from "effect";

import {
  NotModelledYet,
  OpaqueStatement,
  SchemaDiffError,
  UnmatchedTransaction,
} from "@uncutsql/core";
import type { StatementOutcomeCode } from "@uncutsql/core";

import { preconditionMessage } from "./chain.ts";
import type { resolveConfig } from "./config.ts";
import { InputError, loadConfiguredDialect, readSchemaDocuments } from "./schema-input.ts";

const outcomeCodes: ReadonlySet<string> = new Set<StatementOutcomeCode>([
  NotModelledYet,
  OpaqueStatement,
  UnmatchedTransaction,
]);

/**
 * ADR 0053 Decision 3.3: replays the schema and reports the statement outcomes. Other failures are
 * left out, since one file of a multi-file schema may refer to its siblings. Used by `check` and
 * `ci` (ADR 0076).
 */
export const checkSchema = (
  config: Effect.Success<ReturnType<typeof resolveConfig>>,
  path: string,
) =>
  Effect.gen(function* () {
    const dialect = yield* loadConfiguredDialect(config);
    const { ast, files } = yield* readSchemaDocuments(dialect, path, process.stdin);
    const replayed = yield* Effect.result(dialect.toDatabaseSchema(ast, "after"));
    if (Result.isSuccess(replayed) || !(replayed.failure instanceof SchemaDiffError)) {
      return;
    }
    const diagnostics = replayed.failure.diagnostics.filter(({ code }) => outcomeCodes.has(code));
    if (diagnostics.length) {
      return yield* new InputError({
        message: preconditionMessage(files, new SchemaDiffError({ diagnostics }), path),
      });
    }
  });
