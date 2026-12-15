// The public surface of `@uncutsql/query`: what an application writes definitions with and runs them
// on, the errors it meets, the executors, and the graph schema. Kept to what is needed: the
// checker, the compiler and the definitions' canonical form stay inside.

// Definitions and their types.
export { database, run } from "./database.ts";
export type {
  Database,
  DatabaseOptions,
  GraphMutation,
  GraphQuery,
  ParamsOf,
  ResultOf,
} from "./database.ts";

// A database bound to an executor: Promises, or Effects.
export { connect, connectEffect } from "./connect.ts";
export type { Connected, ConnectedEffect, SafeResult, Transaction } from "./connect.ts";

// Errors, and what an execution error says about a constraint or a contention.
export type { GraphIssue, Location } from "./ast.ts";
export {
  contentionOf,
  GraphCheckError,
  GraphDecodeError,
  GraphExecutionError,
  GraphMissingError,
  GraphParamError,
  violationOf,
} from "./execute.ts";
export type { ConstraintViolation, Contention } from "./execute.ts";

// Executors: SQLite, PostgreSQL, or any driver through graphExecutor; transactions and locks.
export {
  advisoryLock,
  graphExecutor,
  postgresqlExecutor,
  postgresqlPoolExecutor,
  sqliteExecutor,
} from "./execute.ts";
export type {
  AdvisoryKey,
  AdvisoryLockOptions,
  GraphExecutor,
  GraphStatement,
  PostgresqlConnection,
  PostgresqlPool,
  PostgresqlTransaction,
  Ran,
  Row,
  SqliteConnection,
  SqliteTransaction,
  StatementOptions,
  TransactionOptions,
} from "./execute.ts";

// The graph schema: its model, derived from the application contract or replayed from SQL, and
// the module that holds it.
export { graphSchemaFromSql } from "./from-sql.ts";
export type { GraphSchemaOptions } from "./from-sql.ts";
export { renderGraphSchemaModule } from "./schema-module.ts";
export { GraphSchemaError, graphSchemaOf } from "./schema.ts";
export type {
  GraphColumn,
  GraphColumnType,
  GraphRead,
  GraphRelation,
  GraphSchema,
  GraphSchemaDiagnostic,
  GraphTable,
  SqlDialect,
} from "./schema.ts";
