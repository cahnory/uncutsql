import { frozen } from "../lexer/frozen.ts";
import { sqliteLexicon } from "../lexer/lexicon.ts";
import type { SqliteLexicon } from "../lexer/lexicon.ts";
import { namedConstraintRules } from "../operators/named-constraint.ts";
import type { NamedConstraintRules } from "../operators/named-constraint.ts";
import { windowSyntax } from "../operators/window-keyword.ts";
import type { WindowSyntax } from "../operators/window-keyword.ts";
import { sqliteNames } from "./identifier.ts";
import type { SqliteNames } from "./identifier.ts";
import { sqliteAliases } from "./query/alias.ts";
import type { SqliteAliases } from "./query/alias.ts";
import { sqliteWindowNames } from "./window-name.ts";
import type { SqliteWindowNames } from "./window-name.ts";

/** The lexical rules of one lexicon: every rule whose names depend on reserved words. */
export interface SqliteLexical {
  readonly aliases: SqliteAliases;
  readonly constraintLabels: NamedConstraintRules;
  readonly names: SqliteNames;
  readonly windowNames: SqliteWindowNames;
  readonly windowSyntax: WindowSyntax;
}

/** Builds the lexical rules of a lexicon. Later changes to the lexicon's Sets have no effect. */
export const sqliteLexical = (lexicon: SqliteLexicon): SqliteLexical => {
  const names = sqliteNames(lexicon);
  const windowNames = sqliteWindowNames(lexicon);
  const syntax = windowSyntax(windowNames.windowLookaheadName);
  return frozen({
    aliases: sqliteAliases(lexicon, names.nameIdentifier, syntax),
    constraintLabels: namedConstraintRules(names.nameIdentifier),
    names,
    windowNames,
    windowSyntax: syntax,
  });
};

/**
 * Transitional: SQLite's lexical rules, built once, for modules that do not yet
 * receive a lexical record. Removed once every factory takes the record.
 */
export const defaultSqliteLexical: SqliteLexical = sqliteLexical(sqliteLexicon);

export const {
  collationName,
  functionName,
  identifier,
  nameIdentifier,
  qualifierName,
  tableKeyColumnName,
  typeWordName,
} = defaultSqliteLexical.names;
export const { startsWindowSyntax, windowKeyword } = defaultSqliteLexical.windowSyntax;
export const { constraintEntry, constraintLabel, namedConstraint } =
  defaultSqliteLexical.constraintLabels;
export const { resultAlias, resultAliasAfter, sourceAlias } = defaultSqliteLexical.aliases;
export const { baseWindowName, windowName, windowNameAfterKeyword } =
  defaultSqliteLexical.windowNames;
