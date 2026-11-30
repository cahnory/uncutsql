import { lazy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { createDatabaseRule } from "./codecs/create-database.ts";
import type { CreateDatabase } from "./codecs/create-database.ts";
import { createIndexRule } from "./codecs/create-index.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import {
  columnAttributeRule,
  columnDefinitionRule,
  mysqlColumnAttributeMembers,
} from "./codecs/create-table/column-attributes.ts";
import type { MysqlColumnAttributeMembers } from "./codecs/create-table/column-attributes.ts";
import { createTableRule } from "./codecs/create-table/create-table.ts";
import {
  keyPartList,
  mysqlTableElementMembers,
  tableElementRule,
} from "./codecs/create-table/table-elements.ts";
import type { MysqlTableElementMembers } from "./codecs/create-table/table-elements.ts";
import { mysqlTableOptionMembers, tableOptionRule } from "./codecs/create-table/table-options.ts";
import type { MysqlTableOptionMembers } from "./codecs/create-table/table-options.ts";
import type {
  ColumnAttribute,
  ColumnDefinition,
  CreateTable,
  TableElement,
  TableOption,
} from "./codecs/create-table/types.ts";
import { createViewRule } from "./codecs/create-view.ts";
import type { CreateView } from "./codecs/create-view.ts";
import { castTypeRule, mysqlCastTypes } from "./codecs/expression/cast-type.ts";
import type { CastType } from "./codecs/expression/cast-type.ts";
import { expressionFamily } from "./codecs/expression/expression-family.ts";
import type { ExpressionFamily } from "./codecs/expression/expression-family.ts";
import { mysqlExpressionMembers, rejectedSubqueries } from "./codecs/expression/mysql-members.ts";
import type { Expression } from "./codecs/expression/types.ts";
import { mysqlNames } from "./codecs/lexical.ts";
import { queryRule } from "./codecs/query/query.ts";
import type { Query } from "./codecs/query/types.ts";
import { mysqlStatementMembers, schemaRule, statementRule } from "./codecs/schema.ts";
import type { MysqlStatementMembers, Statement } from "./codecs/schema.ts";
import { typeName as typeNameRule } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import { copyLexicon, freezeLexicon, mysqlLexicon } from "./lexer/lexicon.ts";
import type { MysqlLexicon } from "./lexer/lexicon.ts";

/** The codecs of one MySQL grammar. Each `mysqlGrammar()` call builds its own. */
export interface MysqlGrammar {
  /** The cast types of `CAST(expr AS type)`. */
  readonly castType: Codec<CastType>;
  /** One column attribute, with `CONSTRAINT [symbol]` before CHECK. */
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
  /** A schema document: statements separated by `;`, with empty statements allowed. */
  readonly schema: Codec<readonly Statement[]>;
  /** One statement without terminator, dispatched on the keyword after `CREATE`. */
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

/** The factories an assembly calls. Internal: tests instrument them; there is no override. */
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
 * Assembles a grammar from its factories: the composition root of the dialect. It copies the
 * lexicon, builds the names, the type name and the cast type once, then the expression. Member
 * records are plain frozen records built here. The expression's self-reference is tied once with
 * `lazy`; decoding and encoding build nothing.
 */
export const assembleMysqlGrammar = (rules: MysqlGrammarRules): MysqlGrammar => {
  const lexicon = copyLexicon(mysqlLexicon);
  const names = rules.mysqlNames(lexicon);
  const type = rules.typeName();
  const castType = rules.castType(Object.freeze(mysqlCastTypes()));
  const expression: Codec<Expression> = lazy(() => family.expression);
  // No subquery in the subset: the record rejects them, and a later task ties a query knot here.
  const subqueries = Object.freeze(rejectedSubqueries());
  const lexical = { castType, lexicon, names };
  const family: ExpressionFamily<Expression> = rules.expressionFamily({
    expression,
    members: (context) => Object.freeze(rules.expressionMembers(context, lexical, subqueries)),
  });
  // Statements: each member record is built once, a plain frozen record inside the assembly.
  const elementLexical = { expression, names };
  const columnAttributes = Object.freeze(mysqlColumnAttributeMembers(elementLexical));
  const columnAttribute = columnAttributeRule(columnAttributes, names);
  const columnDefinition = columnDefinitionRule({ columnAttribute, names, typeName: type });
  const tableElements = Object.freeze(mysqlTableElementMembers(elementLexical));
  const tableElement = tableElementRule(tableElements, columnDefinition, names);
  const tableOptions = Object.freeze(mysqlTableOptionMembers());
  const tableOption = tableOptionRule(tableOptions);
  const createDatabase = createDatabaseRule({
    characterSet: tableOptions.CharacterSet,
    collate: tableOptions.Collate,
    names,
  });
  const createTable = createTableRule({ names, tableElement, tableOption });
  const createIndex = createIndexRule({ keyParts: keyPartList(elementLexical), names });
  // Queries take the expression as a parameter; the subset has no subquery, so no knot.
  const query = rules.query({ expression, names });
  const createView = createViewRule({ names, query });
  const statements = Object.freeze(
    mysqlStatementMembers({ createDatabase, createIndex, createTable, createView }),
  );
  const statement = statementRule(statements);
  return Object.freeze({
    castType,
    columnAttribute,
    columnAttributes,
    columnDefinition,
    createDatabase,
    createIndex,
    createTable,
    createView,
    expression,
    identifier: names.identifier,
    lexicon: freezeLexicon(lexicon),
    query,
    schema: schemaRule(statement),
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
 * Builds an independent MySQL grammar: a frozen record of codecs, built once per call. It takes
 * no argument and has no override hook (ADR 0009 Decision 9). Nothing is registered or shared,
 * so grammars coexist.
 */
export const mysqlGrammar = (): MysqlGrammar => assembleMysqlGrammar(mysqlGrammarRules);

/** The default grammar. The published codecs are its fields. */
export const grammar: MysqlGrammar = mysqlGrammar();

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

/** The query of the default grammar. */
export const query: Codec<Query> = grammar.query;

/** A column definition of the default grammar (`ADD COLUMN`, `MODIFY COLUMN`). */
export const columnDefinition: Codec<ColumnDefinition> = grammar.columnDefinition;

/** A column attribute of the default grammar (`ALTER COLUMN … SET DEFAULT`). */
export const columnAttribute: Codec<ColumnAttribute> = grammar.columnAttribute;

/** A table element of the default grammar (`ADD` of keys and constraints). */
export const tableElement: Codec<TableElement> = grammar.tableElement;
