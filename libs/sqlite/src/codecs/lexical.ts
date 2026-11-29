import type { Codec } from "@uncutsql/codec";

import { frozen } from "../lexer/frozen.ts";
import { sqliteLexicon } from "../lexer/lexicon.ts";
import type { SqliteLexicon } from "../lexer/lexicon.ts";
import { namedConstraintRules } from "../operators/named-constraint.ts";
import type { NamedConstraintRules } from "../operators/named-constraint.ts";
import { windowSyntax } from "../operators/window-keyword.ts";
import type { WindowSyntax } from "../operators/window-keyword.ts";
import { createRelationHeaders } from "./create-table-header.ts";
import type { CreateHeaders, RelationKind } from "./create-table-header.ts";
import { foreignKeyClauseRule } from "./foreign-key-clause.ts";
import type { ForeignKeyClause } from "./foreign-key-clause.ts";
import { foreignKeyOptionRule } from "./foreign-key/action.ts";
import type { ForeignKeyOption } from "./foreign-key/action.ts";
import { sqliteNames } from "./identifier.ts";
import type { SqliteNames } from "./identifier.ts";
import { indexedColumnRule } from "./indexed-column.ts";
import type { IndexedColumn } from "./indexed-column.ts";
import { sqliteAliases } from "./query/alias.ts";
import type { SqliteAliases } from "./query/alias.ts";
import { indexHintRule } from "./query/index-hint.ts";
import type { IndexHint } from "./query/types.ts";
import { tableReferenceRule } from "./table-reference.ts";
import type { TableReference } from "./table-reference.ts";
import { typeNameRules } from "./type-name.ts";
import type { TypeNameRules } from "./type-name.ts";
import { sqliteWindowNames } from "./window-name.ts";
import type { SqliteWindowNames } from "./window-name.ts";

/** The lexical rules of one lexicon: every rule whose names depend on reserved words. */
export interface SqliteLexical {
  readonly aliases: SqliteAliases;
  readonly constraintLabels: NamedConstraintRules;
  /** `CREATE [TEMP] <kind> [IF NOT EXISTS] <reference>`, for each relation kind. */
  readonly createHeaders: CreateHeaders;
  readonly foreignKeyClause: Codec<ForeignKeyClause>;
  readonly foreignKeyOption: Codec<ForeignKeyOption>;
  readonly indexedColumn: Codec<IndexedColumn>;
  readonly indexHint: Codec<IndexHint>;
  readonly names: SqliteNames;
  readonly tableReference: Codec<TableReference>;
  /** Built once: CAST and column declarations share one type-word rule. */
  readonly typeNames: TypeNameRules;
  readonly windowNames: SqliteWindowNames;
  readonly windowSyntax: WindowSyntax;
}

/** Builds the lexical rules of a lexicon. Later changes to the lexicon's Sets have no effect. */
export const sqliteLexical = (lexicon: SqliteLexicon): SqliteLexical => {
  const names = sqliteNames(lexicon);
  const windowNames = sqliteWindowNames(lexicon);
  const syntax = windowSyntax(windowNames.windowLookaheadName);
  const tableReference = tableReferenceRule(names);
  const foreignKeyOption = foreignKeyOptionRule(names);
  const lexical: SqliteLexical = {
    aliases: sqliteAliases(lexicon, names.nameIdentifier, syntax),
    constraintLabels: namedConstraintRules(names.nameIdentifier),
    createHeaders: createRelationHeaders(tableReference),
    foreignKeyClause: foreignKeyClauseRule(names, foreignKeyOption),
    foreignKeyOption,
    indexedColumn: indexedColumnRule(names),
    indexHint: indexHintRule(names),
    names,
    tableReference,
    typeNames: typeNameRules(names),
    windowNames,
    windowSyntax: syntax,
  };
  // Every member is frozen: the factory records already are, and so are these codecs.
  freezeEach([
    lexical.foreignKeyClause,
    foreignKeyOption,
    lexical.indexedColumn,
    lexical.indexHint,
    tableReference,
  ]);
  return frozen(lexical);
};

/** Freezes each value, without a type parameter per value. */
const freezeEach = (values: readonly object[]): void => {
  for (const value of values) {
    frozen(value);
  }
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
export const { foreignKeyClause, foreignKeyOption, indexedColumn, indexHint, tableReference } =
  defaultSqliteLexical;
export const createTableHeader = defaultSqliteLexical.createHeaders.TABLE;
export const createRelationHeader = (kind: RelationKind) =>
  defaultSqliteLexical.createHeaders[kind];
export const { cast: columnType, columnDeclaration: columnDeclarationType } =
  defaultSqliteLexical.typeNames;
