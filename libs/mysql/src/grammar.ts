import { lazy } from "@uncutsql/codec";
import type { Codec, ExpressionFamily } from "@uncutsql/codec";

import { alterTableActionRule, alterTableRule } from "./codecs/alter-table.ts";
import type { AlterTable, AlterTableAction } from "./codecs/alter-table.ts";
import { createDatabaseRule } from "./codecs/create-database.ts";
import type { CreateDatabase } from "./codecs/create-database.ts";
import { createIndexRule } from "./codecs/create-index.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import {
  columnAttributeRule,
  columnDefinitionRule,
  mysqlColumnAttributeMembers,
  mysqlColumnCombinations,
} from "./codecs/create-table/column-attributes.ts";
import type {
  MysqlColumnAttributeMembers,
  MysqlColumnCombinations,
} from "./codecs/create-table/column-attributes.ts";
import { createTableRule } from "./codecs/create-table/create-table.ts";
import {
  copyIndexTypes,
  keyPartList,
  mysqlIndexTypes,
  mysqlKeyPartMembers,
  mysqlTableElementMembers,
  tableElementRule,
} from "./codecs/create-table/table-elements.ts";
import type {
  MysqlIndexTypes,
  MysqlKeyPartMembers,
  MysqlTableElementMembers,
} from "./codecs/create-table/table-elements.ts";
import { mysqlTableOptionMembers, tableOptionRule } from "./codecs/create-table/table-options.ts";
import type { MysqlTableOptionMembers } from "./codecs/create-table/table-options.ts";
import type {
  ColumnAttribute,
  ColumnDefinition,
  CreateTable,
  DefaultAttribute,
  TableElement,
  TableOption,
} from "./codecs/create-table/types.ts";
import { createViewRule } from "./codecs/create-view.ts";
import type { CreateView } from "./codecs/create-view.ts";
import { deleteRule, insertRule, truncateRule, updateRule } from "./codecs/data-statements.ts";
import type { MysqlDataStatementCodecs } from "./codecs/data-statements.ts";
import { alterDatabaseRule, dropDatabaseRule } from "./codecs/database-changes.ts";
import type { AlterDatabase, DropDatabase } from "./codecs/database-changes.ts";
import { declareExternalTableRule } from "./codecs/declare-external.ts";
import type { DeclareExternalTable } from "./codecs/declare-external.ts";
import { castTypeRule, copyCastTypes, mysqlCastTypes } from "./codecs/expression/cast-type.ts";
import type { CastType, MysqlCastTypes } from "./codecs/expression/cast-type.ts";
import { expressionFamily } from "./codecs/expression/expression-family.ts";
import { mysqlExpressionMembers, rejectedSubqueries } from "./codecs/expression/mysql-members.ts";
import type { Expression } from "./codecs/expression/types.ts";
import { mysqlNames, mysqlTokens } from "./codecs/lexical.ts";
import { queryRule } from "./codecs/query/query.ts";
import type { Query } from "./codecs/query/types.ts";
import { mysqlStatementMembers, schemaRule, statementRule } from "./codecs/schema.ts";
import type { MysqlStatementMembers, Statement } from "./codecs/schema.ts";
import { mysqlSyntax } from "./codecs/syntax.ts";
import { dropTableRule, dropViewRule, renameTableRule } from "./codecs/table-changes.ts";
import type { DropTable, DropView, RenameTable } from "./codecs/table-changes.ts";
import {
  copyTypeNameMembers,
  mysqlTypeNameMembers,
  typeName as typeNameRule,
} from "./codecs/type-name.ts";
import type { MysqlTypeNameMembers, TypeName } from "./codecs/type-name.ts";
import { copyLexicon, freezeLexicon, mysqlLexicon } from "./lexer/lexicon.ts";
import type { MysqlLexicon } from "./lexer/lexicon.ts";
import { copyTrivia, mysqlTrivia } from "./lexer/trivia.ts";
import type { MysqlTrivia } from "./lexer/trivia.ts";

/** The codecs of one MySQL grammar. Each `mysqlGrammar()` call builds its own. */
export interface MysqlGrammar {
  /** `ALTER {DATABASE | SCHEMA} name option […]`. */
  readonly alterDatabase: Codec<AlterDatabase>;
  /** `ALTER TABLE [db.]name action [, …]`. */
  readonly alterTable: Codec<AlterTable>;
  /** One action of `ALTER TABLE`, which migration scripts share. */
  readonly alterTableAction: Codec<AlterTableAction>;
  /** The cast types of `CAST(expr AS type)`. */
  readonly castType: Codec<CastType>;
  /** One column attribute, through the column attribute members. */
  readonly columnAttribute: Codec<ColumnAttribute>;
  /** The column attribute forms, by `_tag`. A frozen record. */
  readonly columnAttributes: MysqlColumnAttributeMembers;
  /** `name type [attribute …]`. */
  readonly columnDefinition: Codec<ColumnDefinition>;
  /** `CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] name [option …]`. */
  readonly createDatabase: Codec<CreateDatabase>;
  /** `CREATE [UNIQUE] INDEX name ON [db.]table (key_part, …)`. */
  readonly createIndex: Codec<CreateIndex>;
  /** `CREATE TABLE [IF NOT EXISTS] [db.]name ( element [, …] ) [option [[,] …]]`. */
  readonly createTable: Codec<CreateTable>;
  /** `CREATE VIEW [db.]name [(column, …)] AS query`. */
  readonly createView: Codec<CreateView>;
  /** The data statements: single-table UPDATE and DELETE, INSERT … VALUES and TRUNCATE. */
  readonly dataStatements: MysqlDataStatementCodecs;
  /** `DECLARE EXTERNAL TABLE [db.]name ( [element, …] )`. */
  readonly declareExternalTable: Codec<DeclareExternalTable>;
  /** `DROP {DATABASE | SCHEMA} name`. */
  readonly dropDatabase: Codec<DropDatabase>;
  /** `DROP TABLE [db.]name [, …]`. */
  readonly dropTable: Codec<DropTable>;
  /** `DROP VIEW [db.]name [, …]`. */
  readonly dropView: Codec<DropView>;
  /** The expression of ADR 0009 Decision 4. */
  readonly expression: Codec<Expression>;
  /** A database, table, column, index or constraint name: bare unless reserved, or backticked. */
  readonly identifier: Codec<string>;
  /** A frozen copy of the grammar's keywords. */
  readonly lexicon: MysqlLexicon;
  /**
   * The query of ADR 0009 Decision 4, used by views: SELECT cores, joins, set operators, then
   * `ORDER BY` and `LIMIT`.
   */
  readonly query: Codec<Query>;
  /** `RENAME TABLE [db.]a TO [db.]b [, …]`. */
  readonly renameTable: Codec<RenameTable>;
  /** A schema document: statements separated by `;`, with empty statements allowed. */
  readonly schema: Codec<readonly Statement[]>;
  /** One statement without terminator, dispatched on its verb and the keyword after it. */
  readonly statement: Codec<Statement>;
  /** The statement kinds. A frozen record. */
  readonly statements: MysqlStatementMembers;
  /** A column definition, or a table constraint or index with its `CONSTRAINT [symbol]`. */
  readonly tableElement: Codec<TableElement>;
  /** The table constraint and index forms, by `_tag`. A frozen record. */
  readonly tableElements: MysqlTableElementMembers;
  /** One table option. */
  readonly tableOption: Codec<TableOption>;
  /** The table option forms, by `_tag`. A frozen record. */
  readonly tableOptions: MysqlTableOptionMembers;
  /** A column type. */
  readonly typeName: Codec<TypeName>;
}

/**
 * The hooks of a derived grammar. Each receives MySQL's data and returns the replacement; the
 * assembly builds every rule that depends on it from the replacement. Nothing is mutated or
 * registered, so grammars built with and without a hook coexist.
 */
export interface MysqlGrammarOverrides {
  /**
   * The cast types of `CAST(expr AS type)`, with their parameters. A name left out is refused by
   * every `CAST`: in expressions, CHECK, defaults, generated columns, key parts and views.
   */
  readonly castTypes?: (base: MysqlCastTypes) => MysqlCastTypes;
  /**
   * The column attribute forms, by `_tag` (`ConstraintCheck` reads `CONSTRAINT [symbol] CHECK`),
   * read by every column definition. `rejectingMember` refuses a form.
   */
  readonly columnAttributes?: (base: MysqlColumnAttributeMembers) => MysqlColumnAttributeMembers;
  /**
   * The combination rules every column definition applies to each attribute, on decode and
   * encode. `base` holds MySQL's (`GENERATED ALWAYS AS` directly after the type).
   */
  readonly columnCombinations?: (base: MysqlColumnCombinations) => MysqlColumnCombinations;
  /** Replaces the data statement codecs, for a derived dialect that refuses them. */
  readonly dataStatements?: (base: MysqlDataStatementCodecs) => MysqlDataStatementCodecs;
  /** Whether `ALTER TABLE` reads `DROP CONSTRAINT name` (MySQL's grammar does not yet). */
  readonly dropConstraint?: boolean;
  /** Replaces the external-table codec, for a derived dialect that refuses the declaration. */
  readonly externalTable?: (base: Codec<DeclareExternalTable>) => Codec<DeclareExternalTable>;
  /**
   * The index types of `USING`, read by every PRIMARY KEY, UNIQUE, INDEX and CREATE INDEX: each
   * accepted or refused with a committed error. `base` is MySQL's (`HASH` refused).
   */
  readonly indexTypes?: (base: MysqlIndexTypes) => MysqlIndexTypes;
  /**
   * The key-part forms (`Column`, `Expression`), read by every PRIMARY KEY, UNIQUE, INDEX and
   * CREATE INDEX. `base` holds the grammar's own members; `rejectingMember` refuses a form.
   */
  readonly keyParts?: (base: MysqlKeyPartMembers) => MysqlKeyPartMembers;
  /**
   * The keywords and reserved words. The result is folded to upper case and copied; every name
   * of the grammar reads and writes it.
   */
  readonly lexicon?: (base: MysqlLexicon) => MysqlLexicon;
  /**
   * The comment rules. Every token, the expression, the statement dispatch and the schema
   * document read the returned trivia.
   */
  readonly trivia?: (base: MysqlTrivia) => MysqlTrivia;
  /**
   * The type names of column definitions, by lower-case first word: a canonical type or a
   * committed rejection. A word left out is not a type name.
   */
  readonly typeNames?: (base: MysqlTypeNameMembers) => MysqlTypeNameMembers;
}

/** The factories an assembly calls. Internal: tests instrument them; hooks are overrides. */
export interface MysqlGrammarRules {
  readonly castType: typeof castTypeRule;
  readonly expressionFamily: typeof expressionFamily;
  readonly expressionMembers: typeof mysqlExpressionMembers;
  readonly mysqlNames: typeof mysqlNames;
  readonly query: typeof queryRule;
  readonly typeName: typeof typeNameRule;
}

export const mysqlGrammarRules: MysqlGrammarRules = Object.freeze({
  castType: castTypeRule,
  expressionFamily,
  expressionMembers: mysqlExpressionMembers,
  mysqlNames,
  query: queryRule,
  typeName: typeNameRule,
});

/**
 * Assembles a grammar from its factories and hooks: the composition root of the dialect. It
 * builds the tokens from the trivia (MySQL's, or the `trivia` hook's), then copies the lexicon,
 * the type names and the cast types (each MySQL's or its hook's), builds the names, the type name
 * and the cast type once, then the expression. The key-part list is built once from the key-part
 * members and read by table elements and CREATE INDEX. Every factory receives the assembly's
 * tokens. Member records are plain frozen records built here. The
 * expression's self-reference is tied once with `lazy`; decoding and encoding build nothing.
 */
export const assembleMysqlGrammar = (
  rules: MysqlGrammarRules,
  overrides: MysqlGrammarOverrides = {},
): MysqlGrammar => {
  const tokens = mysqlTokens(copyTrivia(overrides.trivia?.(mysqlTrivia) ?? mysqlTrivia));
  const syntax = mysqlSyntax(tokens);
  const lexicon = copyLexicon(overrides.lexicon?.(mysqlLexicon) ?? mysqlLexicon);
  const names = rules.mysqlNames(lexicon, tokens);
  const baseTypeNames = Object.freeze(mysqlTypeNameMembers());
  const typeNames = copyTypeNameMembers(overrides.typeNames?.(baseTypeNames) ?? baseTypeNames);
  const type = rules.typeName(typeNames, syntax);
  const baseCastTypes = Object.freeze(mysqlCastTypes());
  const castType = rules.castType(
    copyCastTypes(overrides.castTypes?.(baseCastTypes) ?? baseCastTypes),
    syntax,
  );
  const expression: Codec<Expression> = lazy(() => family.expression);
  // No subquery in the subset: the record rejects them, and a later task ties a query knot here.
  const subqueries = Object.freeze(rejectedSubqueries(syntax));
  const lexical = { castType, lexicon, names, syntax };
  const family: ExpressionFamily<Expression> = rules.expressionFamily({
    expression,
    members: (context) => Object.freeze(rules.expressionMembers(context, lexical, subqueries)),
    trivia: tokens.trivia,
  });
  // Statements: each member record is built once, a plain frozen record inside the assembly.
  const elementLexical = { expression, names, syntax };
  const baseAttributes = Object.freeze(mysqlColumnAttributeMembers(elementLexical));
  const columnAttributes = Object.freeze({
    ...(overrides.columnAttributes?.(baseAttributes) ?? baseAttributes),
  });
  const columnAttribute = columnAttributeRule(columnAttributes, syntax);
  const baseCombinations = Object.freeze(mysqlColumnCombinations());
  const combinations = Object.freeze([
    ...(overrides.columnCombinations?.(baseCombinations) ?? baseCombinations),
  ]);
  const columnDefinition = columnDefinitionRule({
    columnAttribute,
    combinations,
    names,
    syntax,
    typeName: type,
  });
  const baseKeyParts = Object.freeze(mysqlKeyPartMembers(elementLexical));
  const keyPartMembers = Object.freeze({ ...(overrides.keyParts?.(baseKeyParts) ?? baseKeyParts) });
  const keyParts = keyPartList(keyPartMembers, syntax);
  // CREATE INDEX terms carry the IndexTerm role while table-element key lists do not (their bare
  // parts carry IndexColumn directly under the element), so the two lists are separate codecs
  // rather than roles recovered from sibling order in an analyzer. Source maps only.
  const indexTerms = keyPartList(keyPartMembers, syntax, "IndexTerm");
  const baseIndexTypes = copyIndexTypes(mysqlIndexTypes());
  const indexTypes = copyIndexTypes(overrides.indexTypes?.(baseIndexTypes) ?? baseIndexTypes);
  const tableElements = Object.freeze(
    mysqlTableElementMembers(elementLexical, keyParts, indexTypes),
  );
  const tableElement = tableElementRule(tableElements, columnDefinition, names, syntax);
  const tableOptions = Object.freeze(mysqlTableOptionMembers(syntax));
  const tableOption = tableOptionRule(tableOptions, syntax);
  const databaseRules = {
    characterSet: tableOptions.CharacterSet,
    collate: tableOptions.Collate,
    names,
    syntax,
  };
  const createDatabase = createDatabaseRule(databaseRules);
  const alterDatabase = alterDatabaseRule(databaseRules);
  const dropDatabase = dropDatabaseRule(databaseRules);
  const tableChangeRules = { names, syntax };
  const dropTable = dropTableRule(tableChangeRules);
  const dropView = dropViewRule(tableChangeRules);
  const renameTable = renameTableRule(tableChangeRules);
  const createTable = createTableRule({ names, syntax, tableElement, tableOption });
  const alterTableAction = alterTableActionRule({
    characterSet: tableOptions.CharacterSet,
    collate: tableOptions.Collate,
    columnDefinition,
    defaultAttribute: columnAttributes.Default as Codec<DefaultAttribute>,
    dropConstraint: overrides.dropConstraint ?? false,
    names,
    syntax,
    tableElement,
  });
  const alterTable = alterTableRule({ action: alterTableAction, names, syntax });
  const createIndex = createIndexRule({ indexTypes, keyParts: indexTerms, names, syntax });
  // Queries take the expression as a parameter; the subset has no subquery, so no knot.
  const query = rules.query({ expression, names, syntax });
  const createView = createViewRule({ names, query, syntax });
  const baseDeclareExternalTable = declareExternalTableRule({ names, syntax, typeName: type });
  const declareExternalTable =
    overrides.externalTable?.(baseDeclareExternalTable) ?? baseDeclareExternalTable;
  const dataRules = { expression, names, syntax };
  const baseDataStatements = Object.freeze({
    delete: deleteRule(dataRules),
    insert: insertRule(dataRules),
    truncate: truncateRule(dataRules),
    update: updateRule(dataRules),
  });
  const dataStatements = Object.freeze({
    ...(overrides.dataStatements?.(baseDataStatements) ?? baseDataStatements),
  });
  const statements = Object.freeze(
    mysqlStatementMembers({
      ...dataStatements,
      alterDatabase,
      alterTable,
      createDatabase,
      createIndex,
      createTable,
      createView,
      declareExternalTable,
      dropDatabase,
      dropTable,
      dropView,
      renameTable,
    }),
  );
  const statement = statementRule(statements, tokens.trivia);
  return Object.freeze({
    alterDatabase,
    alterTable,
    alterTableAction,
    castType,
    columnAttribute,
    columnAttributes,
    columnDefinition,
    createDatabase,
    createIndex,
    createTable,
    createView,
    dataStatements,
    declareExternalTable,
    dropDatabase,
    dropTable,
    dropView,
    expression,
    identifier: names.identifier,
    lexicon: freezeLexicon(lexicon),
    query,
    renameTable,
    schema: schemaRule(statement, tokens.trivia),
    statement,
    statements,
    tableElement,
    tableElements,
    tableOption,
    tableOptions,
    typeName: type,
  });
};

/**
 * Builds an independent MySQL grammar: a frozen record of codecs, built once per call. Without
 * overrides it is MySQL 8.4's; each hook of `overrides` replaces the data it names and every rule
 * that reads it. Nothing is registered or shared, so grammars coexist.
 */
export const mysqlGrammar = (overrides?: MysqlGrammarOverrides): MysqlGrammar =>
  assembleMysqlGrammar(mysqlGrammarRules, overrides);

/** The default grammar. The published codecs are its fields. */
export const grammar: MysqlGrammar = mysqlGrammar();

/**
 * Internal: MySQL's grammar with every index type accepted, so that the writers shared by the
 * family (migration scripts, the read-back of `fromDatabaseSchema`) can write a derived target's
 * `USING HASH`. The model profile decides which index types a target may write.
 */
export const familyGrammar: MysqlGrammar = mysqlGrammar({
  indexTypes: (base) => ({ ...base, HASH: { _tag: "Accepted" } }),
});

/** The MySQL expression of the default grammar. */
export const expression: Codec<Expression> = grammar.expression;

/** A schema document of the default grammar. */
export const schema: Codec<readonly Statement[]> = grammar.schema;

/** `CREATE DATABASE` of the default grammar. */
export const createDatabase: Codec<CreateDatabase> = grammar.createDatabase;

/** `CREATE TABLE` of the default grammar. */
export const createTable: Codec<CreateTable> = grammar.createTable;

/** `CREATE INDEX` of the default grammar. */
export const createIndex: Codec<CreateIndex> = grammar.createIndex;

/** `CREATE VIEW` of the default grammar. */
export const createView: Codec<CreateView> = grammar.createView;

/** `DECLARE EXTERNAL TABLE` of the default grammar. */
export const declareExternalTable: Codec<DeclareExternalTable> = grammar.declareExternalTable;

/** The query of the default grammar. */
export const query: Codec<Query> = grammar.query;

/** A column definition of the default grammar (`ADD COLUMN`, `MODIFY COLUMN`). */
export const columnDefinition: Codec<ColumnDefinition> = grammar.columnDefinition;

/** A column attribute of the default grammar (`ALTER COLUMN … SET DEFAULT`). */
export const columnAttribute: Codec<ColumnAttribute> = grammar.columnAttribute;

/** A table element of the default grammar (`ADD` of keys and constraints). */
export const tableElement: Codec<TableElement> = grammar.tableElement;
