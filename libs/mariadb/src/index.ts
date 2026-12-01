// The MariaDB dialect (ADR 0012): the grammar, the model, lowering and the dialect record.
export { fromDatabaseSchema, toDatabaseSchema } from "./model.ts";
export { canonicalDatabaseSchema, encodeMigration, lowerMigration } from "./lowering.ts";
export { dialect } from "./dialect.ts";
export { skipMariadbTrivia, trivia } from "./tokens.ts";
export {
  columnAttribute,
  columnDefinition,
  createDatabase,
  createIndex,
  createTable,
  createView,
  expression,
  grammar,
  mariadbGrammar,
  query,
  schema,
  tableElement,
} from "./grammar.ts";
export type { MariadbGrammar } from "./grammar.ts";
