// The MariaDB dialect (ADR 0012): the grammar and the model. Lowering arrives with a later slice.
export { fromDatabaseSchema, toDatabaseSchema } from "./model.ts";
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
