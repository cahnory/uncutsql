import { grammar } from "../grammar.ts";

/*
 * The published CREATE TABLE codecs are fields of the default grammar. The
 * rules are in `create-table-statement/create-table-statement-rule.ts`. Rules
 * that the grammar assembles must not import this module.
 */
/** Shared body; single-statement and schema-file APIs own their terminators. */
export const createTableStatementBodyGrammar = grammar.createTableStatementBodyGrammar;
/** Retain the explicit-column API for schema models and migration rendering. */
export const createTableBodyGrammar = grammar.createTableBodyGrammar;
export const createTableGrammar = grammar.createTableGrammar;
export const createTable = grammar.createTable;
export const createTableStatementGrammar = grammar.createTableStatementGrammar;
export const createTableStatement = grammar.createTableStatement;
export {
  createTableBodyRule,
  createTableGrammarRule,
  createTableStatementBodyRule,
  createTableStatementGrammarRule,
  statementDocument,
} from "./create-table-statement/create-table-statement-rule.ts";
export type {
  CreateTable,
  CreateTableStatement,
  CreateTableStatementRules,
  StatementDocument,
} from "./create-table-statement/create-table-statement-rule.ts";
