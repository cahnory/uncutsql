// The libSQL dialect (ADR 0017): the grammar, composed over SQLite's, its model, lowering,
// semantics and dialect record.
export { createTable, expression, grammar, libsqlGrammar, schema } from "./grammar.ts";
export type { LibsqlGrammar, LibsqlTableOption } from "./grammar.ts";
export { isVectorIndex, libsqlDiagnostics } from "./diagnostics.ts";
export type { LibsqlStatement } from "./diagnostics.ts";
export { dialect } from "./dialect.ts";
export {
  encodeMigration,
  fromDatabaseSchema,
  lowerMigration,
  model,
  toDatabaseSchema,
} from "./model.ts";
export { resolveSemanticSchema } from "./semantics.ts";
export { isVectorType, vectorTypeNames } from "./vector.ts";
