import { grammar } from "./grammar.ts";

/*
 * The published schema codecs are fields of the default grammar. The rules are
 * in `schema-rule.ts`. Rules that the grammar assembles must not import this
 * module.
 */
export const schemaGrammar = grammar.schemaGrammar;
export const schema = grammar.schema;
export {
  schemaGrammarRule,
  sqliteSchemaStatements,
  sqliteStatementMembers,
  statementBodyRule,
} from "./schema-rule.ts";
export type {
  SqliteSchemaStatements,
  SqliteStatementMembers,
  SqliteStatementRules,
  SqliteStatementSources,
  Statement,
  StatementMember,
  StatementMembers,
  StatementOf,
} from "./schema-rule.ts";
