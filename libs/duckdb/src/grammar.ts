import { lazy } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { alterTableRule } from "./codecs/alter-table.ts";
import { createIndexRule } from "./codecs/create-index.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import { createSchemaRule } from "./codecs/create-schema.ts";
import type { CreateSchema } from "./codecs/create-schema.ts";
import { ddlSyntax } from "./codecs/create-table/clauses.ts";
import {
  columnAttributeRule,
  columnDefinitionRule,
  duckdbColumnAttributeMembers,
} from "./codecs/create-table/column-attributes.ts";
import type { DuckdbColumnAttributeMembers } from "./codecs/create-table/column-attributes.ts";
import { createTableRule } from "./codecs/create-table/create-table.ts";
import {
  duckdbTableConstraintMembers,
  tableElementRule,
} from "./codecs/create-table/table-constraints.ts";
import type { DuckdbTableConstraintMembers } from "./codecs/create-table/table-constraints.ts";
import type {
  ColumnAttribute,
  ColumnDefinition,
  CreateTable,
  TableElement,
} from "./codecs/create-table/types.ts";
import { createViewRule } from "./codecs/create-view.ts";
import type { CreateView } from "./codecs/create-view.ts";
import { createTemporaryTableRule, guardRule, insertRule } from "./codecs/data.ts";
import { dropIndexRule, dropSchemaRule, dropTableRule, dropViewRule } from "./codecs/drop.ts";
import { duckdbExpressionMembers, rejectedSubqueries } from "./codecs/expression/duckdb-members.ts";
import { expressionFamily } from "./codecs/expression/expression-family.ts";
import type { ExpressionFamily } from "./codecs/expression/expression-family.ts";
import { tokenPositions } from "./codecs/expression/members.ts";
import type { Expression } from "./codecs/expression/types.ts";
import { duckdbNames } from "./codecs/lexical.ts";
import type { DuckdbNames } from "./codecs/lexical.ts";
import { queryRule } from "./codecs/query/query.ts";
import type { Query } from "./codecs/query/types.ts";
import { duckdbStatementMembers, schemaRule, statementRule } from "./codecs/schema.ts";
import type { DuckdbStatementMembers, Statement } from "./codecs/schema.ts";
import { beginRule, commitRule } from "./codecs/session.ts";
import { typeNameRule } from "./codecs/type-name.ts";
import type { TypeName } from "./codecs/type-name.ts";
import { copyLexicon, duckdbLexicon, freezeLexicon } from "./lexer/lexicon.ts";
import type { DuckdbLexicon } from "./lexer/lexicon.ts";
import { trivia } from "./lexer/trivia.ts";

/** The codecs of one DuckDB grammar. Each `duckdbGrammar()` call builds its own. */
export interface DuckdbGrammar {
  /** One column attribute, read through the `columnAttributes` record. */
  readonly columnAttribute: Codec<ColumnAttribute>;
  /** The column attribute forms. A frozen record. */
  readonly columnAttributes: DuckdbColumnAttributeMembers;
  /** `name type [attribute …]`. */
  readonly columnDefinition: Codec<ColumnDefinition>;
  /** `CREATE [UNIQUE] INDEX name ON [schema.]table (term, …)`. */
  readonly createIndex: Codec<CreateIndex>;
  readonly createSchema: Codec<CreateSchema>;
  readonly createTable: Codec<CreateTable>;
  /** `CREATE VIEW [schema.]name [(column, …)] AS query`. */
  readonly createView: Codec<CreateView>;
  /** The expression of ADR 0013 Decision 4. */
  readonly expression: Codec<Expression>;
  /** The name codecs, one per grammar position, built from the grammar's lexicon. */
  readonly lexical: DuckdbNames;
  /** A frozen copy of the grammar's keywords. */
  readonly lexicon: DuckdbLexicon;
  /** The query of a view: SELECT cores, set operators, ORDER BY and LIMIT. */
  readonly query: Codec<Query>;
  /** A schema document: statements separated by `;`, with empty statements allowed. */
  readonly schema: Codec<readonly Statement[]>;
  /** One statement without terminator, dispatched on its first words. */
  readonly statement: Codec<Statement>;
  /** The statement kinds. A frozen record. */
  readonly statements: DuckdbStatementMembers;
  /** The table constraint forms. A frozen record. */
  readonly tableConstraints: DuckdbTableConstraintMembers;
  /** A column definition or a table constraint. */
  readonly tableElement: Codec<TableElement>;
  /** A column type of ADR 0013 Decision 4, nested types included. */
  readonly typeName: Codec<TypeName>;
}

/** The factories an assembly calls. Internal: tests instrument them. */
export interface DuckdbGrammarRules {
  readonly columnAttributes: typeof duckdbColumnAttributeMembers;
  readonly duckdbNames: typeof duckdbNames;
  readonly expressionFamily: typeof expressionFamily;
  readonly expressionMembers: typeof duckdbExpressionMembers;
  readonly query: typeof queryRule;
  readonly statements: typeof duckdbStatementMembers;
  readonly tableConstraints: typeof duckdbTableConstraintMembers;
  readonly typeName: typeof typeNameRule;
}

export const duckdbGrammarRules: DuckdbGrammarRules = Object.freeze({
  columnAttributes: duckdbColumnAttributeMembers,
  duckdbNames,
  expressionFamily,
  expressionMembers: duckdbExpressionMembers,
  query: queryRule,
  statements: duckdbStatementMembers,
  tableConstraints: duckdbTableConstraintMembers,
  typeName: typeNameRule,
});

/**
 * Assembles a grammar from its factories: the composition root of the dialect. The lexicon is
 * copied first. The type-name knot and the expression knot are each tied once here with `lazy`;
 * casts and typed literals receive the type name as a parameter, and types never contain
 * expressions, so the knots do not cross. Member records are plain frozen records built here;
 * decoding and encoding build nothing. Nothing is registered or shared, so grammars coexist.
 */
export const assembleDuckdbGrammar = (rules: DuckdbGrammarRules): DuckdbGrammar => {
  const lexicon = copyLexicon(duckdbLexicon);
  const lexical = rules.duckdbNames(lexicon);
  // STRUCT, MAP, UNION and the [] suffixes contain types: the rule reads itself through the knot.
  const typeName: Codec<TypeName> = lazy(() => type);
  const type = rules.typeName({ lexicon, typeName });
  const tokens = tokenPositions(trivia);
  const expression: Codec<Expression> = lazy(() => family.expression);
  // No subquery in the subset: the record rejects them, and a later task ties a query knot here.
  const subqueries = Object.freeze(rejectedSubqueries(tokens));
  const expressionLexical = { lexicon, names: lexical, tokens, typeName: type };
  const family: ExpressionFamily<Expression> = rules.expressionFamily({
    expression,
    members: (context) =>
      Object.freeze(rules.expressionMembers(context, expressionLexical, subqueries)),
    trivia,
  });

  const syntax = ddlSyntax(tokens);
  const elementLexical = { expression, names: lexical, syntax };
  const columnAttributes = Object.freeze(rules.columnAttributes(elementLexical));
  const columnAttribute = columnAttributeRule(columnAttributes, syntax);
  const columnDefinition = columnDefinitionRule({
    columnAttribute,
    names: lexical,
    syntax,
    typeName: type,
  });
  const tableConstraints = Object.freeze(rules.tableConstraints(elementLexical));
  const tableElement = tableElementRule(tableConstraints, columnDefinition, syntax);
  const createSchema = createSchemaRule({ names: lexical, syntax });
  const createTable = createTableRule({ names: lexical, syntax, tableElement });
  const createIndex = createIndexRule({ expression, names: lexical, syntax });
  // The query takes the expression as a parameter; the expression reads no query (see above).
  const query = rules.query({ expression, names: lexical, syntax });
  const createView = createViewRule({ names: lexical, query, syntax });
  const statements = Object.freeze(
    rules.statements({
      alterTable: alterTableRule({
        columnDefinition,
        expression,
        names: lexical,
        syntax,
        typeName: type,
      }),
      begin: beginRule(syntax),
      commit: commitRule(syntax),
      createIndex,
      createSchema,
      createTable,
      createTemporaryTable: createTemporaryTableRule({ expression, names: lexical, syntax }),
      createView,
      dropIndex: dropIndexRule({ names: lexical, syntax }),
      dropSchema: dropSchemaRule({ names: lexical, syntax }),
      dropTable: dropTableRule({ names: lexical, syntax }),
      dropView: dropViewRule({ names: lexical, syntax }),
      guard: guardRule({ expression, names: lexical, syntax }),
      insert: insertRule({ expression, names: lexical, syntax }),
    }),
  );
  const statement = statementRule(statements, trivia);
  return Object.freeze({
    columnAttribute,
    columnAttributes,
    columnDefinition,
    createIndex,
    createSchema,
    createTable,
    createView,
    expression,
    lexical,
    lexicon: freezeLexicon(lexicon),
    query,
    schema: schemaRule(statement, trivia),
    statement,
    statements,
    tableConstraints,
    tableElement,
    typeName: type,
  });
};

/**
 * Builds an independent DuckDB grammar: a frozen record of codecs, built once per call. Nothing
 * is registered or shared, so grammars coexist.
 */
export const duckdbGrammar = (): DuckdbGrammar => assembleDuckdbGrammar(duckdbGrammarRules);

/** The default grammar. The published codecs are its fields. */
export const grammar: DuckdbGrammar = duckdbGrammar();

/** The column type codec of the default grammar. */
export const typeName: Codec<TypeName> = grammar.typeName;

/** The expression of the default grammar. */
export const expression: Codec<Expression> = grammar.expression;

/** A schema document of the default grammar. */
export const schema: Codec<readonly Statement[]> = grammar.schema;

/** One statement of the default grammar, without terminator. */
export const statement: Codec<Statement> = grammar.statement;

/** CREATE SCHEMA of the default grammar. */
export const createSchema: Codec<CreateSchema> = grammar.createSchema;

/** CREATE TABLE of the default grammar. */
export const createTable: Codec<CreateTable> = grammar.createTable;

/** CREATE INDEX of the default grammar. */
export const createIndex: Codec<CreateIndex> = grammar.createIndex;

/** CREATE VIEW of the default grammar. */
export const createView: Codec<CreateView> = grammar.createView;

/** The view query of the default grammar. */
export const query: Codec<Query> = grammar.query;
