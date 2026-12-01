// Compile-only checks, run by `tsc` (pnpm check:types); not a test file.
import type { Codec } from "@uncutsql/codec";

import type { TypeNameKey } from "../src/codecs/type-name.ts";
import type { grammar, MysqlGrammarOverrides, MysqlTrivia } from "../src/index.ts";
import { mysqlGrammar } from "../src/index.ts";
import type {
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
  DefaultAttribute,
  Expression,
  ExpressionDefault,
  KeyPart,
  LiteralDefault,
  MysqlColumnAttributeMembers,
  MysqlStatementMembers,
  MysqlTableElementMembers,
  MysqlTableOptionMembers,
  NowDefault,
  Query,
  query,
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
assertType<Equal<typeof query, Codec<Query>>>();
assertType<Equal<Statement, CreateDatabase | CreateIndex | CreateTable | CreateView>>();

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
