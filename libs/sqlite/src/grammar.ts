import { lazy } from "@uncutsql/codec";
import type { Codec, Errors, Requirements } from "@uncutsql/codec";

import {
  columnConstraintRule,
  sqliteColumnConstraintMembers,
} from "./codecs/column-constraint/column-constraint-rule.ts";
import type {
  ColumnConstraintCodec,
  ColumnConstraintMembers,
  ColumnConstraintOf,
  SqliteColumnConstraintMembers,
  TaggedColumnConstraintMembers,
} from "./codecs/column-constraint/column-constraint-rule.ts";
import {
  columnDefinitionRule,
  columnWithLabelRule,
} from "./codecs/column-definition/column-definition-rule.ts";
import type { ColumnDefinition } from "./codecs/column-definition/column-definition-rule.ts";
import {
  createTableBodyRule,
  createTableGrammarRule,
  createTableStatementBodyRule,
  createTableStatementGrammarRule,
  statementDocument,
} from "./codecs/create-table-statement/create-table-statement-rule.ts";
import type {
  CreateTable,
  CreateTableStatement,
  StatementDocument,
} from "./codecs/create-table-statement/create-table-statement-rule.ts";
import { expressionFamily } from "./codecs/expression/expression-rule.ts";
import type { ExpressionGrammar } from "./codecs/expression/expression-rule.ts";
import type { ExpressionContext, ExpressionMembers } from "./codecs/expression/members.ts";
import { sqliteExpressionMembers, subqueryRules } from "./codecs/expression/sqlite-members.ts";
import type { SqliteExpressionMembers, SubqueryRules } from "./codecs/expression/sqlite-members.ts";
import type { Expression, ExpressionNode } from "./codecs/expression/types.ts";
import { queryFamily, queryRules } from "./codecs/query/query.ts";
import type { QueryRules } from "./codecs/query/query.ts";
import type { ResultColumnContext } from "./codecs/query/result-column.ts";
import type { Query } from "./codecs/query/types.ts";
import {
  sqliteTableConstraintMembers,
  tableConstraintRule,
} from "./codecs/table-constraint/table-constraint-rule.ts";
import type {
  SqliteTableConstraintMembers,
  TableConstraintCodec,
  TableConstraintMembers,
  TableConstraintOf,
  TaggedTableConstraintMembers,
} from "./codecs/table-constraint/table-constraint-rule.ts";
import { tableDefinitionRule } from "./codecs/table-definition/table-definition-rule.ts";
import type { TableDefinition } from "./codecs/table-definition/table-definition-rule.ts";
import { schemaGrammarRule, sqliteSchemaStatements, statementBodyRule } from "./schema-rule.ts";
import type { Statement } from "./schema-rule.ts";

/**
 * Replaces the expression forms of a grammar.
 *
 * `base` holds the SQLite forms built for this grammar, one per node kind: the
 * primary forms in the order they are tried, then the infix forms. `self` is the
 * assembled expression, for forms that contain expressions. `context` holds the
 * expression at each precedence, the query and the constant classifier, for
 * forms that classify their child expressions. Spread `base` to keep its forms.
 * Keys placed before the spread are tried first, keys placed after it last.
 *
 * The result is checked against `Self`: every node kind needs a member, and
 * every member must read and write nodes of `Self`, and classify them as
 * constants or not.
 *
 * A grammar with another expression type can annotate this override with
 * `PrimaryExpressionsOverride<Self>` instead of passing `Self` to
 * `sqliteGrammar`: the call then infers `Self` from it, and the column and
 * table constraint types from the `columnConstraints` and `tableConstraints`
 * overrides. TypeScript does not
 * infer the remaining type arguments of a call that passes one explicitly.
 */
export type PrimaryExpressionsOverride<Self extends ExpressionNode = Expression> = (
  base: SqliteExpressionMembers<Self>,
  self: Codec<Self>,
  context: ExpressionContext<Self>,
) => ExpressionMembers<Self>;

/**
 * Replaces the column constraint forms of a grammar.
 *
 * `base` holds the SQLite forms, built over the grammar's expression. Spread it
 * to keep them, and leave a key out to remove a form: `({ Collate, ...base }) =>
 * base`. Forms are tried in the record's order. Each key must be the `_tag` of
 * the constraint its member reads, and the grammar's constraint type is the
 * union of the members' values.
 */
export type ColumnConstraintsOverride<
  Self extends ExpressionNode = Expression,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
> = (base: SqliteColumnConstraintMembers<Self>) => TaggedColumnConstraintMembers<Members>;

/**
 * Replaces the table constraint forms of a grammar.
 *
 * `base` holds the SQLite forms, built over the grammar's expression. Spread it
 * to keep them, and leave a key out to remove a form: `({ Check, ...base }) =>
 * base`. Forms are tried in the record's order. Each key must be the `_tag` of
 * the constraint its member reads, and the grammar's table constraint type is
 * the union of the members' values.
 */
export type TableConstraintsOverride<
  Self extends ExpressionNode = Expression,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
> = (base: SqliteTableConstraintMembers<Self>) => TaggedTableConstraintMembers<TableMembers>;

/** The rule factories that a grammar calls on its recursive chain. */
export interface SqliteGrammarRules extends QueryRules, SubqueryRules {
  readonly expressionFamily: typeof expressionFamily;
}

const sqliteGrammarRules: SqliteGrammarRules = Object.freeze({
  ...queryRules,
  ...subqueryRules,
  expressionFamily,
});

export interface SqliteGrammarOverrides<
  Self extends ExpressionNode = Expression,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
> {
  readonly columnConstraints?: ColumnConstraintsOverride<Self, Members>;
  /**
   * Wraps the rule factories, to observe when they run. A wrapper must return
   * what the factory returns: this hook does not change the grammar.
   */
  readonly instrumentRules?: (rules: SqliteGrammarRules) => SqliteGrammarRules;
  readonly primaryExpressions?: PrimaryExpressionsOverride<Self>;
  readonly tableConstraints?: TableConstraintsOverride<Self, TableMembers>;
}

/** Overrides of a grammar whose expression type is not the SQLite `Expression`. */
export interface DerivedSqliteGrammarOverrides<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
> extends SqliteGrammarOverrides<Self, Members, TableMembers> {
  /** Required: its result is what relates the SQLite nodes to `Self`. */
  readonly primaryExpressions: PrimaryExpressionsOverride<Self>;
}

/** The table definition of a grammar: its columns and its table constraints. */
export type SqliteTableDefinition<
  Self extends ExpressionNode = Expression,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
> = TableDefinition<ColumnDefinition<ColumnConstraintOf<Members>>, TableConstraintOf<TableMembers>>;

/**
 * A codec of a grammar, which fails and requires what its constraints do. A
 * column codec passes its column members only.
 */
type GrammarCodec<
  A,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers = Members,
> = Codec<
  A,
  Errors<Members[keyof Members]> | Errors<TableMembers[keyof TableMembers]>,
  Requirements<Members[keyof Members]> | Requirements<TableMembers[keyof TableMembers]>
>;
/** A whole-source codec of a grammar. */
type GrammarDocument<
  A,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
> = StatementDocument<
  A,
  Errors<Members[keyof Members]> | Errors<TableMembers[keyof TableMembers]>,
  Requirements<Members[keyof Members]> | Requirements<TableMembers[keyof TableMembers]>
>;

/** The CREATE TABLE statement of a grammar: explicit columns, or AS a query of `Self`. */
type GrammarCreateTableStatement<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
> = CreateTableStatement<SqliteTableDefinition<Self, Members, TableMembers>, Self>;

/** The CREATE TABLE of a grammar with explicit columns. */
type GrammarCreateTable<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
> = CreateTable<SqliteTableDefinition<Self, Members, TableMembers>>;

/** The schema statements of a grammar. */
type GrammarStatements<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
> = readonly Statement<GrammarCreateTableStatement<Self, Members, TableMembers>, Self>[];

/**
 * The codecs of one grammar. Every field is built from the same expression,
 * and the column and table codecs from the same constraint members. CREATE
 * TABLE AS, INDEX, VIEW and TRIGGER read the grammar's own expression and
 * queries.
 */
export interface SqliteGrammar<
  Self extends ExpressionNode = Expression,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
> extends ExpressionGrammar<Self> {
  readonly columnConstraint: ColumnConstraintCodec<Members>;
  /** The column constraint forms, after the `columnConstraints` override. */
  readonly columnConstraints: Members;
  readonly columnDefinition: GrammarCodec<ColumnDefinition<ColumnConstraintOf<Members>>, Members>;
  readonly createTable: GrammarDocument<
    GrammarCreateTable<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
  /** CREATE TABLE with explicit columns, without terminator. */
  readonly createTableBodyGrammar: GrammarCodec<
    GrammarCreateTable<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
  readonly createTableGrammar: GrammarCodec<
    GrammarCreateTable<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
  readonly createTableStatement: GrammarDocument<
    GrammarCreateTableStatement<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
  /** CREATE TABLE or CREATE TABLE AS, without terminator. */
  readonly createTableStatementBodyGrammar: GrammarCodec<
    GrammarCreateTableStatement<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
  readonly createTableStatementGrammar: GrammarCodec<
    GrammarCreateTableStatement<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
  /** The query for each context in which result columns are named. */
  readonly queries: Readonly<Record<ResultColumnContext, Codec<Query<Self>>>>;
  readonly schema: GrammarDocument<
    GrammarStatements<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
  readonly schemaGrammar: GrammarCodec<
    GrammarStatements<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
  readonly tableConstraint: TableConstraintCodec<TableMembers>;
  /** The table constraint forms, after the `tableConstraints` override. */
  readonly tableConstraints: TableMembers;
  readonly tableDefinition: GrammarCodec<
    SqliteTableDefinition<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
}

/** Builds a value on the first call, and returns it on every call. */
const once = <A>(build: () => A): (() => A) => {
  let built: { readonly value: A } | undefined;
  return () => {
    built ??= { value: build() };
    return built.value;
  };
};

const assemble = <
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
>(
  primaryExpressions: PrimaryExpressionsOverride<Self>,
  columnConstraints: ColumnConstraintsOverride<Self, Members>,
  tableConstraints: TableConstraintsOverride<Self, TableMembers>,
  rules: SqliteGrammarRules,
): SqliteGrammar<Self, Members, TableMembers> => {
  // Expressions contain queries and queries contain expressions. The expression
  // family is built on first use, inside this call, so its memo belongs to this
  // grammar alone. The queries, their FROM clause and the column codecs are
  // built now, and reading or writing builds nothing.
  const family = once(() =>
    rules.expressionFamily({
      members: (context) =>
        primaryExpressions(sqliteExpressionMembers(context, rules), expression, context),
      query: queries.result,
    }),
  );
  const expression: Codec<Self> = lazy(() => family().expression);
  const { queries } = queryFamily(expression, rules);
  const expressions: ExpressionGrammar<Self> = {
    constancy: (value) => family().constancy(value),
    expression,
    isExpression: (node): node is Self => family().isExpression(node),
    query: queries.result,
  };
  const members = columnConstraints(sqliteColumnConstraintMembers(expressions));
  Object.freeze(members);
  const columnConstraint = columnConstraintRule(members);
  const tableMembers = tableConstraints(sqliteTableConstraintMembers(expressions));
  Object.freeze(tableMembers);
  const tableConstraint = tableConstraintRule(tableMembers);
  const tableDefinition = tableDefinitionRule({
    column: columnWithLabelRule({ constraint: columnConstraint }),
    tableConstraint,
  });
  // CREATE TABLE AS, INDEX, VIEW and TRIGGER read this grammar's expression and queries.
  const statements = sqliteSchemaStatements({ expression, queries });
  const createTableStatementBodyGrammar = createTableStatementBodyRule({
    createTableAs: statements.createTableAs,
    tableDefinition,
  });
  const createTableBodyGrammar = createTableBodyRule(createTableStatementBodyGrammar);
  const createTableGrammar = createTableGrammarRule(createTableBodyGrammar);
  const createTableStatementGrammar = createTableStatementGrammarRule(
    createTableStatementBodyGrammar,
  );
  const schemaGrammar = schemaGrammarRule(
    statementBodyRule({
      createTable: createTableStatementBodyGrammar,
      statements,
    }),
  );
  return Object.freeze({
    ...expressions,
    columnConstraint,
    columnConstraints: members,
    columnDefinition: columnDefinitionRule({ constraint: columnConstraint }),
    createTable: statementDocument(createTableGrammar),
    createTableBodyGrammar,
    createTableGrammar,
    createTableStatement: statementDocument(createTableStatementGrammar),
    createTableStatementBodyGrammar,
    createTableStatementGrammar,
    queries,
    schema: statementDocument(schemaGrammar),
    schemaGrammar,
    tableConstraint,
    tableConstraints: tableMembers,
    tableDefinition,
  });
};

// SQLite's own forms cover `Expression` exactly, so the default keeps them all.
const sqliteExpressions: PrimaryExpressionsOverride = (base) => base;
const sqliteColumnConstraints = <Self extends ExpressionNode>(
  base: SqliteColumnConstraintMembers<Self>,
): TaggedColumnConstraintMembers<SqliteColumnConstraintMembers<Self>> => base;
const sqliteTableConstraints = <Self extends ExpressionNode>(
  base: SqliteTableConstraintMembers<Self>,
): TaggedTableConstraintMembers<SqliteTableConstraintMembers<Self>> => base;

/** A grammar assembled with or without each constraint override. */
type AssembledGrammar<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
> =
  | SqliteGrammar<Self>
  | SqliteGrammar<Self, Members>
  | SqliteGrammar<Self, SqliteColumnConstraintMembers<Self>, TableMembers>
  | SqliteGrammar<Self, Members, TableMembers>;

/** Assembles a grammar with its constraint overrides, or SQLite's forms without them. */
const assembleOverrides = <
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
>(
  primaryExpressions: PrimaryExpressionsOverride<Self>,
  { columnConstraints, tableConstraints }: SqliteGrammarOverrides<Self, Members, TableMembers>,
  rules: SqliteGrammarRules,
): AssembledGrammar<Self, Members, TableMembers> => {
  if (columnConstraints === undefined) {
    return tableConstraints === undefined
      ? assemble(primaryExpressions, sqliteColumnConstraints, sqliteTableConstraints, rules)
      : assemble(primaryExpressions, sqliteColumnConstraints, tableConstraints, rules);
  }
  return tableConstraints === undefined
    ? assemble(primaryExpressions, columnConstraints, sqliteTableConstraints, rules)
    : assemble(primaryExpressions, columnConstraints, tableConstraints, rules);
};

/** True for overrides that bring their own expression forms, and so their own `Self`. */
const isDerived = <
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
>(
  overrides:
    | SqliteGrammarOverrides<Expression, Members, TableMembers>
    | DerivedSqliteGrammarOverrides<Self, Members, TableMembers>,
): overrides is DerivedSqliteGrammarOverrides<Self, Members, TableMembers> =>
  overrides.primaryExpressions !== undefined;

/**
 * Assembles a SQLite grammar: the composition root of the dialect.
 *
 * Each call builds an independent, frozen record of codecs. Nothing is
 * registered or mutated, so grammars with different overrides coexist.
 *
 * A grammar with another expression type passes that type as `Self`, the only
 * explicit type argument, and must override `primaryExpressions`. The column
 * and table constraint types are inferred from the `columnConstraints` and
 * `tableConstraints` overrides.
 */
export function sqliteGrammar<
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers,
>(
  overrides?: SqliteGrammarOverrides<Expression, Members, TableMembers>,
): SqliteGrammar<Expression, Members, TableMembers>;
export function sqliteGrammar<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
>(
  overrides: DerivedSqliteGrammarOverrides<Self, Members, TableMembers>,
): SqliteGrammar<Self, Members, TableMembers>;
export function sqliteGrammar<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
>(
  overrides?:
    | SqliteGrammarOverrides<Expression, Members, TableMembers>
    | DerivedSqliteGrammarOverrides<Self, Members, TableMembers>,
):
  | AssembledGrammar<Expression, Members, TableMembers>
  | AssembledGrammar<Self, Members, TableMembers> {
  if (overrides === undefined) {
    return assemble(
      sqliteExpressions,
      sqliteColumnConstraints,
      sqliteTableConstraints,
      sqliteGrammarRules,
    );
  }
  const rules = overrides.instrumentRules?.(sqliteGrammarRules) ?? sqliteGrammarRules;
  return isDerived(overrides)
    ? assembleOverrides(overrides.primaryExpressions, overrides, rules)
    : assembleOverrides(sqliteExpressions, overrides, rules);
}

/** The default grammar. The published SQLite codecs are its fields. */
export const grammar = sqliteGrammar();
