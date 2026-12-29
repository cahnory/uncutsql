// Compile-only checks, run by `tsc` (pnpm check:types); not a test file.
import type { Codec } from "@uncutsql/codec";

import type { TypeNameKey } from "../src/codecs/type-name.ts";
import type { grammar, MysqlGrammarOverrides, MysqlTrivia } from "../src/index.ts";
import { mysqlGrammar, rejectingMember } from "../src/index.ts";
import type {
  AlterDatabase,
  AlterTable,
  CastType,
  CheckAttribute,
  ColumnAttribute,
  ColumnDefinition,
  CreateDatabase,
  createDatabase,
  CreateIndex,
  createIndex,
  CreateTable,
  createTable,
  CreateView,
  createView,
  DatabaseOption,
  DataStatement,
  DeclareExternalTable,
  declareExternalTable,
  DefaultAttribute,
  DropDatabase,
  DropTable,
  DropView,
  Expression,
  ExpressionDefault,
  ExpressionKeyPart,
  KeyPart,
  LiteralDefault,
  MysqlCastTypes,
  MysqlColumnAttributeMembers,
  MysqlColumnCombination,
  MysqlColumnCombinations,
  MysqlKeyPartMembers,
  MysqlLexicon,
  MysqlStatementMembers,
  MysqlTableElementMembers,
  MysqlTableOptionMembers,
  MysqlTypeNameMembers,
  NowDefault,
  Query,
  query,
  RenameTable,
  schema,
  Statement,
  StatementMember,
  TableConstraint,
  TableElement,
  TableOption,
  TypeName,
} from "../src/index.ts";
import type { columnTypeMappings } from "../src/semantic/column-type.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T => true as T;

// The published statement codecs have the documented AST types.
assertType<Equal<typeof schema, Codec<readonly Statement[]>>>();
assertType<Equal<typeof createDatabase, Codec<CreateDatabase>>>();
assertType<Equal<typeof createTable, Codec<CreateTable>>>();
assertType<Equal<typeof createIndex, Codec<CreateIndex>>>();
assertType<Equal<typeof createView, Codec<CreateView>>>();
assertType<Equal<typeof declareExternalTable, Codec<DeclareExternalTable>>>();
assertType<
  Equal<MysqlStatementMembers["DECLARE_EXTERNAL_TABLE"]["codec"], Codec<DeclareExternalTable>>
>();
assertType<Equal<typeof query, Codec<Query>>>();
assertType<
  Equal<
    Statement,
    | AlterDatabase
    | AlterTable
    | CreateDatabase
    | CreateIndex
    | CreateTable
    | CreateView
    | DataStatement
    | DeclareExternalTable
    | DropDatabase
    | DropTable
    | DropView
    | RenameTable
  >
>();

// The grammar's fields.
assertType<Equal<typeof grammar.columnAttribute, Codec<ColumnAttribute>>>();
assertType<Equal<typeof grammar.columnDefinition, Codec<ColumnDefinition>>>();
assertType<Equal<typeof grammar.tableElement, Codec<TableElement>>>();
assertType<Equal<typeof grammar.tableOption, Codec<TableOption>>>();
assertType<Equal<typeof grammar.typeName, Codec<TypeName>>>();
assertType<Equal<typeof grammar.columnAttributes, MysqlColumnAttributeMembers>>();
assertType<Equal<typeof grammar.tableElements, MysqlTableElementMembers>>();
assertType<Equal<typeof grammar.tableOptions, MysqlTableOptionMembers>>();
assertType<Equal<typeof grammar.statements, MysqlStatementMembers>>();
assertType<Equal<MysqlStatementMembers["TABLE"], StatementMember<CreateTable>>>();
assertType<Equal<MysqlStatementMembers["INDEX"], StatementMember<CreateIndex>>>();
assertType<Equal<MysqlStatementMembers["VIEW"], StatementMember<CreateView>>>();

// The three DEFAULT forms are distinct shapes under one tag.
assertType<Equal<DefaultAttribute, ExpressionDefault | LiteralDefault | NowDefault>>();
assertType<Equal<NowDefault["now"], number>>();
assertType<Equal<ExpressionDefault["expression"], Expression>>();
const literalIsNotExpression: ExpressionDefault = {
  _tag: "Default",
  // @ts-expect-error: a literal default is not an expression default.
  literal: { _tag: "NullLiteral" },
};
void literalIsNotExpression;

// Table constraints and indexes, key parts and options.
assertType<
  Equal<TableConstraint["_tag"], "Check" | "ForeignKey" | "Index" | "PrimaryKey" | "Unique">
>();
assertType<Equal<TableOption["_tag"], "CharacterSet" | "Collate" | "Engine">>();
assertType<Equal<DatabaseOption["_tag"], "CharacterSet" | "Collate">>();
const functional: KeyPart = { expression: { _tag: "NullLiteral" }, order: "DESC" };
const prefix: KeyPart = { column: "a", length: 10 };
void [functional, prefix];
// @ts-expect-error: INDEX names are required.
const unnamed: TableConstraint = { _tag: "Index", keyParts: [{ column: "a" }] };
void unnamed;
// @ts-expect-error: the referenced columns are required.
const noReferenced: TableConstraint = { _tag: "ForeignKey", columns: ["a"], referencedTable: "p" };
void noReferenced;

// The semantic type table has exactly one entry per type name (ADR 0011, Decision 1).
assertType<Equal<keyof typeof columnTypeMappings, TypeNameKey>>();

// The trivia hook returns trivia data; a derived grammar has the default grammar's type.
assertType<Equal<ReturnType<typeof mysqlGrammar>, typeof grammar>>();
assertType<
  Equal<NonNullable<MysqlGrammarOverrides["trivia"]>, (base: MysqlTrivia) => MysqlTrivia>
>();
// @ts-expect-error: a rejection needs its message.
mysqlGrammar({ trivia: () => ({ rejected: [{ prefix: "/*X!" }] }) });

// The data and member hooks: a derived grammar keeps every field's type, without casts.
const derived = mysqlGrammar({
  castTypes: ({ json, ...rest }) => (void json, { ...rest, float: "none" }),
  keyParts: (base) => ({ ...base, Expression: rejectingMember(base.Expression, "refused") }),
  lexicon: (base) => ({ keywords: base.keywords, reserved: new Set([...base.reserved, "X"]) }),
  typeNames: (base) => ({ ...base, gadget: { _tag: "Rejected", message: "refused" } }),
});
assertType<Equal<typeof derived, typeof grammar>>();
assertType<Equal<typeof derived.createIndex, Codec<CreateIndex>>>();
assertType<Equal<typeof derived.createTable, Codec<CreateTable>>>();
assertType<Equal<typeof derived.typeName, Codec<TypeName>>>();
assertType<Equal<typeof derived.castType, Codec<CastType>>>();
assertType<Equal<MysqlKeyPartMembers["Expression"], Codec<ExpressionKeyPart>>>();
assertType<
  Equal<NonNullable<MysqlGrammarOverrides["lexicon"]>, (base: MysqlLexicon) => MysqlLexicon>
>();
assertType<
  Equal<
    NonNullable<MysqlGrammarOverrides["typeNames"]>,
    (base: MysqlTypeNameMembers) => MysqlTypeNameMembers
  >
>();
assertType<
  Equal<NonNullable<MysqlGrammarOverrides["castTypes"]>, (base: MysqlCastTypes) => MysqlCastTypes>
>();
// The column hooks: a member record and a list of combination rules over the AST.
const columns = mysqlGrammar({
  columnAttributes: (base) => ({
    ...base,
    ConstraintCheck: rejectingMember(base.ConstraintCheck, "refused"),
  }),
  columnCombinations: (base) => [
    ...base,
    (preceding, next) => (next._tag === "Check" && preceding.length > 0 ? "refused" : undefined),
  ],
});
assertType<Equal<typeof columns, typeof grammar>>();
assertType<Equal<typeof columns.columnDefinition, Codec<ColumnDefinition>>>();
assertType<Equal<MysqlColumnAttributeMembers["ConstraintCheck"], Codec<CheckAttribute>>>();
assertType<
  Equal<
    NonNullable<MysqlGrammarOverrides["columnAttributes"]>,
    (base: MysqlColumnAttributeMembers) => MysqlColumnAttributeMembers
  >
>();
assertType<
  Equal<
    NonNullable<MysqlGrammarOverrides["columnCombinations"]>,
    (base: MysqlColumnCombinations) => MysqlColumnCombinations
  >
>();
assertType<
  Equal<
    MysqlColumnCombination,
    (preceding: readonly ColumnAttribute[], next: ColumnAttribute) => string | undefined
  >
>();
// @ts-expect-error: a combination rule returns a message, not a boolean.
mysqlGrammar({ columnCombinations: (base) => [...base, () => true] });
// @ts-expect-error: a type-name member reads as a canonical type name.
mysqlGrammar({ typeNames: (base) => ({ ...base, gadget: { _tag: "Type", name: "gadget" } }) });
// @ts-expect-error: cast parameters are a closed list.
mysqlGrammar({ castTypes: (base) => ({ ...base, float: "length2" }) });
