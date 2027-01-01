import type { EncodeError, ParseError } from "@uncutsql/codec";
import type { Dialect, SchemaDiffError, StatementEditError } from "@uncutsql/core";

import { toDatabaseSchema, toDataFlow } from "./database.ts";
import { combineDocuments } from "./documents.ts";
import { sqliteStatementCarrier, sqliteStatementEditor } from "./edit-statements.ts";
import { fitGuard } from "./fit-guard.ts";
import { grammar } from "./grammar.ts";
import { encodeMigration, lowerMigration } from "./migration.ts";
import type { MigrationPlan, MigrationPlanError } from "./migration.ts";
import type { Statement } from "./schema-rule.ts";
import { schema } from "./schema.ts";
import { resolveSemanticSchema } from "./semantic-schema.ts";
import { typeChange } from "./type-change.ts";

export const dialect: Dialect<
  readonly Statement[],
  MigrationPlan,
  ParseError | EncodeError | SchemaDiffError | MigrationPlanError | StatementEditError,
  never,
  never
> & {
  readonly resolveSemanticSchema: typeof resolveSemanticSchema;
  readonly typeChange: typeof typeChange;
} = {
  carryStatements: sqliteStatementCarrier(grammar),
  // The concatenation, which keeps the document boundaries for the diagnostics.
  combineSchemas: combineDocuments,
  editStatements: sqliteStatementEditor(grammar),
  encodeMigration,
  fitGuard,
  format: schema.encode,
  lowerMigration,
  name: "sqlite",
  parse: schema.decode,
  resolveSemanticSchema,
  supportsDataStatements: true,
  supportsDropGuards: true,
  toDatabaseSchema,
  toDataFlow,
  typeChange,
};
