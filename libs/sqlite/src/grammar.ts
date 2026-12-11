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
import { sqliteLexical } from "./codecs/lexical.ts";
import type { SqliteLexical } from "./codecs/lexical.ts";
import { queryFamily, queryRules } from "./codecs/query/query.ts";
import type { QueryRules } from "./codecs/query/query.ts";
import type { ResultColumnContext } from "./codecs/query/result-column.ts";
import type { FromClause, Query } from "./codecs/query/types.ts";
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
import { sqliteTableOptions, tableOptionsRule } from "./codecs/table-options.ts";
import type { SqliteTableOptions, TableOption, TableOptionWords } from "./codecs/table-options.ts";
import { frozen } from "./lexer/frozen.ts";
import { copyLexicon, freezeLexicon, sqliteLexicon } from "./lexer/lexicon.ts";
import type { SqliteLexicon } from "./lexer/lexicon.ts";
import {
  schemaGrammarRule,
  sqliteSchemaStatements,
  sqliteStatements,
  statementBodyRule,
} from "./schema-rule.ts";
import type { Statement, StatementMembers } from "./schema-rule.ts";

/**
 * Replaces the expression forms of a grammar.
 *
 * `base` holds the SQLite forms built for this grammar, one per node kind: the
 * primary forms in the order they are tried, then the infix forms. `self` is the
 * assembled expression, for forms that contain expressions. `context` holds the
 * expression at each precedence, the query and the constant classifier, for
 * forms that classify their child expressions. `lexical` is the grammar's
 * lexical record, for forms that read names: it is also `context.lexical`, and
 * an override may leave it out. Spread `base` to keep its forms.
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
  lexical: SqliteLexical,
) => ExpressionMembers<Self>;

/**
 * Replaces the column constraint forms of a grammar.
 *
 * `base` holds the SQLite forms, built over the grammar's expression and
 * lexical record. Spread it to keep them, and leave a key out to remove a form:
 * `({ Collate, ...base }) => base`. Forms are tried in the record's order. Each
 * key must be the `_tag` of the constraint its member reads, and the grammar's
 * constraint type is the union of the members' values. `lexical` is the
 * grammar's lexical record, for forms that read names; an override may leave
 * it out.
 */
export type ColumnConstraintsOverride<
  Self extends ExpressionNode = Expression,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
> = (
  base: SqliteColumnConstraintMembers<Self>,
  lexical: SqliteLexical,
) => TaggedColumnConstraintMembers<Members>;

/**
 * Replaces the table constraint forms of a grammar.
 *
 * `base` holds the SQLite forms, built over the grammar's expression and
 * lexical record. Spread it to keep them, and leave a key out to remove a form:
 * `({ Check, ...base }) => base`. Forms are tried in the record's order. Each
 * key must be the `_tag` of the constraint its member reads, and the grammar's
 * table constraint type is the union of the members' values. `lexical` is the
 * grammar's lexical record, for forms that read names; an override may leave
 * it out.
 */
export type TableConstraintsOverride<
  Self extends ExpressionNode = Expression,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
> = (
  base: SqliteTableConstraintMembers<Self>,
  lexical: SqliteLexical,
) => TaggedTableConstraintMembers<TableMembers>;

/**
 * Replaces the reserved and contextual words of a grammar. It is not generic:
 * the words change which inputs the grammar reads, never its types.
 */
export type LexiconOverride = (base: SqliteLexicon) => SqliteLexicon;

/**
 * Replaces the table options of a grammar: the words that may follow a CREATE
 * TABLE definition, separated by commas. `base` holds SQLite's options,
 * `["WITHOUT ROWID", "STRICT"]`; spread it to keep them:
 * `(base) => [...base, "FOO BAR"]`. Each option is an uppercase word sequence
 * with single spaces, and options are tried in the list's order. The grammar's
 * option type is the union of the list's elements.
 */
export type TableOptionsOverride<Option extends string = TableOption> = (
  base: SqliteTableOptions,
) => TableOptionWords<Option>;

/**
 * The rule factories that a grammar calls: its lexical record, built once per
 * assembly, and the factories of its recursive chain.
 */
export interface SqliteGrammarRules extends QueryRules, SubqueryRules {
  readonly expressionFamily: typeof expressionFamily;
  readonly sqliteLexical: typeof sqliteLexical;
}

const sqliteGrammarRules: SqliteGrammarRules = frozen({
  ...queryRules,
  ...subqueryRules,
  expressionFamily,
  sqliteLexical,
});

export interface SqliteGrammarOverrides<
  Self extends ExpressionNode = Expression,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
  Option extends string = TableOption,
> {
  readonly columnConstraints?: ColumnConstraintsOverride<Self, Members>;
  /**
   * Wraps the rule factories, to observe when they run. A wrapper must return
   * what the factory returns: this hook does not change the grammar.
   */
  readonly instrumentRules?: (rules: SqliteGrammarRules) => SqliteGrammarRules;
  /**
   * Replaces the reserved and contextual words of the grammar. `base` holds
   * SQLite's words in fresh Sets, built for this call. The result is folded to
   * uppercase and copied: changing its Sets after assembly changes no grammar.
   */
  readonly lexicon?: LexiconOverride;
  readonly primaryExpressions?: PrimaryExpressionsOverride<Self>;
  readonly tableConstraints?: TableConstraintsOverride<Self, TableMembers>;
  readonly tableOptions?: TableOptionsOverride<Option>;
}

/** Overrides of a grammar whose expression type is not the SQLite `Expression`. */
export interface DerivedSqliteGrammarOverrides<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
  Option extends string = TableOption,
> extends SqliteGrammarOverrides<Self, Members, TableMembers, Option> {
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
  Option extends string,
> = CreateTableStatement<SqliteTableDefinition<Self, Members, TableMembers>, Self, Option>;

/** The CREATE TABLE of a grammar with explicit columns. */
type GrammarCreateTable<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
  Option extends string,
> = CreateTable<SqliteTableDefinition<Self, Members, TableMembers>, Option>;

/** The schema statements of a grammar. */
type GrammarStatements<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers,
  TableMembers extends TableConstraintMembers,
  Option extends string,
> = readonly Statement<
  GrammarCreateTableStatement<Self, Members, TableMembers, Option>,
  Self,
  ColumnDefinition<ColumnConstraintOf<Members>>
>[];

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
  Option extends string = TableOption,
> extends ExpressionGrammar<Self> {
  readonly columnConstraint: ColumnConstraintCodec<Members>;
  /** The column constraint forms, after the `columnConstraints` override. */
  readonly columnConstraints: Members;
  readonly columnDefinition: GrammarCodec<ColumnDefinition<ColumnConstraintOf<Members>>, Members>;
  readonly createTable: GrammarDocument<
    GrammarCreateTable<Self, Members, TableMembers, Option>,
    Members,
    TableMembers
  >;
  /** CREATE TABLE with explicit columns, without terminator. */
  readonly createTableBodyGrammar: GrammarCodec<
    GrammarCreateTable<Self, Members, TableMembers, Option>,
    Members,
    TableMembers
  >;
  readonly createTableGrammar: GrammarCodec<
    GrammarCreateTable<Self, Members, TableMembers, Option>,
    Members,
    TableMembers
  >;
  readonly createTableStatement: GrammarDocument<
    GrammarCreateTableStatement<Self, Members, TableMembers, Option>,
    Members,
    TableMembers
  >;
  /** CREATE TABLE or CREATE TABLE AS, without terminator. */
  readonly createTableStatementBodyGrammar: GrammarCodec<
    GrammarCreateTableStatement<Self, Members, TableMembers, Option>,
    Members,
    TableMembers
  >;
  readonly createTableStatementGrammar: GrammarCodec<
    GrammarCreateTableStatement<Self, Members, TableMembers, Option>,
    Members,
    TableMembers
  >;
  /** The FROM clause of the queries. */
  readonly from: Codec<FromClause<Self>>;
  /** The lexical rules built from `lexicon`: names, DDL leaves and type names. */
  readonly lexical: SqliteLexical;
  /** The reserved and contextual words of this grammar, as a frozen copy. */
  readonly lexicon: SqliteLexicon;
  /** The query for each context in which result columns are named. */
  readonly queries: Readonly<Record<ResultColumnContext, Codec<Query<Self>>>>;
  readonly schema: GrammarDocument<
    GrammarStatements<Self, Members, TableMembers, Option>,
    Members,
    TableMembers
  >;
  readonly schemaGrammar: GrammarCodec<
    GrammarStatements<Self, Members, TableMembers, Option>,
    Members,
    TableMembers
  >;
  /** The statement kinds that `schema` dispatches on, in dispatch order. */
  readonly statements: StatementMembers;
  readonly tableConstraint: TableConstraintCodec<TableMembers>;
  /** The table constraint forms, after the `tableConstraints` override. */
  readonly tableConstraints: TableMembers;
  readonly tableDefinition: GrammarCodec<
    SqliteTableDefinition<Self, Members, TableMembers>,
    Members,
    TableMembers
  >;
  /** The table options, after the `tableOptions` override, as a frozen copy. */
  readonly tableOptions: TableOptionWords<Option>;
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
  Option extends string,
>(
  primaryExpressions: PrimaryExpressionsOverride<Self>,
  columnConstraints: ColumnConstraintsOverride<Self, Members>,
  tableConstraints: TableConstraintsOverride<Self, TableMembers>,
  tableOptionsOverride: TableOptionsOverride<Option>,
  lexiconOverride: LexiconOverride,
  rules: SqliteGrammarRules,
): SqliteGrammar<Self, Members, TableMembers, Option> => {
  // The hook receives fresh Sets, and its result is folded and copied into
  // private Sets: no Set that the hook or a caller holds reaches a codec.
  const lexicon = copyLexicon(lexiconOverride(copyLexicon(sqliteLexicon)));
  // The lexical record is built once, before every rule that reads names, and
  // never inside a decoder or an encoder.
  const lexical = rules.sqliteLexical(lexicon);
  // Expressions contain queries and queries contain expressions. The expression
  // family is built on first use, inside this call, so its memo belongs to this
  // grammar alone. The queries, their FROM clause and the column codecs are
  // built now, and reading or writing builds nothing.
  const family = once(() =>
    rules.expressionFamily({
      lexical,
      members: (context) =>
        primaryExpressions(sqliteExpressionMembers(context, rules), expression, context, lexical),
      query: queries.result,
    }),
  );
  const expression: Codec<Self> = lazy(() => family().expression);
  const { from, queries } = queryFamily(expression, lexical, rules);
  const expressions: ExpressionGrammar<Self> = {
    constancy: (value) => family().constancy(value),
    expression,
    isExpression: (node): node is Self => family().isExpression(node),
    query: queries.result,
  };
  const members = columnConstraints(sqliteColumnConstraintMembers(expressions, lexical), lexical);
  frozen(members);
  const columnConstraint = columnConstraintRule(members, lexical);
  const tableMembers = tableConstraints(
    sqliteTableConstraintMembers(expressions, lexical),
    lexical,
  );
  frozen(tableMembers);
  const tableConstraint = tableConstraintRule(tableMembers, lexical);
  const tableDefinition = tableDefinitionRule({
    column: columnWithLabelRule({ constraint: columnConstraint, lexical }),
    lexical,
    tableConstraint,
  });
  // CREATE TABLE AS, INDEX, VIEW and TRIGGER read this grammar's expression,
  // queries and lexical record.
  const columnDefinition = columnDefinitionRule({ constraint: columnConstraint, lexical });
  const statements = sqliteSchemaStatements({
    columnDefinition,
    expression,
    from,
    isExpression: expressions.isExpression,
    lexical,
    queries,
  });
  // The hook's result is copied: changing it after assembly changes no grammar.
  const tableOptions: TableOptionWords<Option> = frozen([
    ...tableOptionsOverride(sqliteTableOptions),
  ]);
  const createTableStatementBodyGrammar = createTableStatementBodyRule({
    createTableAs: statements.createTableAs,
    lexical,
    tableDefinition,
    tableOptions: tableOptionsRule(tableOptions),
  });
  const createTableBodyGrammar = createTableBodyRule(createTableStatementBodyGrammar);
  const createTableGrammar = createTableGrammarRule(createTableBodyGrammar);
  const createTableStatementGrammar = createTableStatementGrammarRule(
    createTableStatementBodyGrammar,
  );
  const statementMembers = sqliteStatements({
    createTable: createTableStatementBodyGrammar,
    statements,
  } as never);
  frozen(statementMembers);
  // Fallback F2 (ADR 0002, Decision 10): the record stays internal and the
  // schema is typed through the fixed `Statement`, which `StatementOf` of this
  // record equals (tests/types.typecheck.ts).
  const statementBody: GrammarCodec<
    Statement<
      GrammarCreateTableStatement<Self, Members, TableMembers, Option>,
      Self,
      ColumnDefinition<ColumnConstraintOf<Members>>
    >,
    Members,
    TableMembers
  > = statementBodyRule<StatementMembers>(statementMembers) as never;
  const schemaGrammar = schemaGrammarRule(statementBody);
  return frozen({
    ...expressions,
    columnConstraint,
    columnConstraints: members,
    columnDefinition,
    createTable: statementDocument(createTableGrammar),
    createTableBodyGrammar,
    createTableGrammar,
    createTableStatement: statementDocument(createTableStatementGrammar),
    createTableStatementBodyGrammar,
    createTableStatementGrammar,
    from,
    lexical,
    // A further frozen copy: the private Sets above stay unreachable.
    lexicon: freezeLexicon(lexicon),
    queries,
    schema: statementDocument(schemaGrammar),
    schemaGrammar,
    statements: statementMembers,
    tableConstraint,
    tableConstraints: tableMembers,
    tableDefinition,
    tableOptions,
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
const sqliteWords: LexiconOverride = (base) => base;
const sqliteOptions: TableOptionsOverride<string> = (base) => base;

/**
 * The overrides as the implementation of `sqliteGrammar` sees them. The
 * overloads relate the hooks to the grammar's `Self`, member and option types.
 * The implementation only defaults each missing hook, so it assembles once,
 * whatever hooks are present: the number of paths stays linear in the number
 * of hooks. Assembly does not depend on `Self` at runtime, so the
 * implementation reads every grammar as one over `Expression` with any members
 * and options.
 */
type ImplementationOverrides = SqliteGrammarOverrides<
  Expression,
  ColumnConstraintMembers,
  TableConstraintMembers,
  string
>;

/**
 * Assembles a SQLite grammar: the composition root of the dialect.
 *
 * Each call builds an independent, frozen record of codecs. Nothing is
 * registered or mutated, so grammars with different overrides coexist.
 *
 * A grammar with another expression type passes that type as `Self`, the only
 * explicit type argument, and must override `primaryExpressions`. The column
 * and table constraint types are inferred from the `columnConstraints` and
 * `tableConstraints` overrides, and the option type from `tableOptions`.
 */
export function sqliteGrammar<
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers,
  Option extends string = TableOption,
>(
  overrides?: SqliteGrammarOverrides<Expression, Members, TableMembers, Option>,
): SqliteGrammar<Expression, Members, TableMembers, Option>;
export function sqliteGrammar<
  Self extends ExpressionNode,
  Members extends ColumnConstraintMembers = SqliteColumnConstraintMembers<Self>,
  TableMembers extends TableConstraintMembers = SqliteTableConstraintMembers<Self>,
  Option extends string = TableOption,
>(
  overrides: DerivedSqliteGrammarOverrides<Self, Members, TableMembers, Option>,
): SqliteGrammar<Self, Members, TableMembers, Option>;
export function sqliteGrammar(overrides: ImplementationOverrides = {}): unknown {
  return assemble(
    overrides.primaryExpressions ?? sqliteExpressions,
    overrides.columnConstraints ?? sqliteColumnConstraints,
    overrides.tableConstraints ?? sqliteTableConstraints,
    overrides.tableOptions ?? sqliteOptions,
    overrides.lexicon ?? sqliteWords,
    overrides.instrumentRules?.(sqliteGrammarRules) ?? sqliteGrammarRules,
  );
}

/** The default grammar. The published SQLite codecs are its fields. */
export const grammar = sqliteGrammar();
