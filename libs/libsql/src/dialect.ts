import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError, StatementEditError } from "@uncutsql/core";
import { dialect as sqlite, sqliteStatementEditor } from "@uncutsql/sqlite";
import type { MigrationPlan, MigrationPlanError } from "@uncutsql/sqlite";

import type { LibsqlStatement } from "./diagnostics.ts";
import { grammar, schema } from "./grammar.ts";
import { encodeMigration, lowerMigration, toDatabaseSchema, toDataFlow } from "./model.ts";
import { resolveSemanticSchema } from "./semantics.ts";

type LibsqlDialect = Dialect<
  readonly LibsqlStatement[],
  MigrationPlan,
  ParseError | EncodeError | SchemaDiffError | MigrationPlanError | StatementEditError,
  never,
  never
>;

/**
 * The libSQL dialect record (ADR 0017 Decision 4): the libSQL grammar's parser and formatter,
 * SQLite's model and lowering profiled with it, libSQL's diagnostics and vector columns as binary.
 * Its name is `"libsql"`, so the SQLite driver refuses a libSQL history and the reverse. No
 * language service: SQLite's is bound to the default grammar.
 */
export const dialect: LibsqlDialect & {
  readonly resolveSemanticSchema: typeof resolveSemanticSchema;
} = {
  // SQLite's concatenation: statements carry no option-specific state.
  combineSchemas: sqlite.combineSchemas as NonNullable<LibsqlDialect["combineSchemas"]>,
  editStatements: sqliteStatementEditor(grammar),
  encodeMigration,
  // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
  experimental: true,
  fitGuard: sqlite.fitGuard!,
  format: schema.encode,
  lowerMigration,
  name: "libsql",
  parse: schema.decode,
  resolveSemanticSchema,
  supportsDataStatements: true,
  supportsDropGuards: true,
  toDatabaseSchema,
  toDataFlow,
  typeChange: sqlite.typeChange,
};
