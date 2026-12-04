// Compile-only checks, run by `tsc` (pnpm check:types); not a test file.
import type { Codec } from "@uncutsql/codec";

import type { PrimitiveTypeName } from "../src/codecs/type-name.ts";
import type {
  AllColumns,
  AlterTable,
  Begin,
  ColumnAttribute,
  ColumnDefinition,
  ColumnIndexTerm,
  Commit,
  CompoundSelect,
  CreateIndex,
  createIndex,
  CreateSchema,
  createSchema,
  CreateTable,
  createTable,
  CreateTemporaryTable,
  CreateView,
  createView,
  DropIndex,
  DropSchema,
  DropTable,
  DropView,
  DuckdbColumnAttributeMembers,
  DuckdbStatementMembers,
  DuckdbTableConstraintMembers,
  Expression,
  ExpressionColumn,
  ExpressionIndexTerm,
  ForeignKeyConstraint,
  FromItem,
  GeneratedAttribute,
  grammar,
  Guard,
  IndexTerm,
  Insert,
  Join,
  Query,
  query,
  QueryBody,
  ReferencesAttribute,
  ResultColumn,
  schema,
  SelectCore,
  Statement,
  statement,
  StatementMember,
  TableConstraint,
  TableElement,
  TableReference,
  TypeName,
} from "../src/index.ts";
import type { primitiveMappings } from "../src/semantic/column-type.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T => true as T;

// The published statement codecs have the documented AST types.
assertType<Equal<typeof schema, Codec<readonly Statement[]>>>();
assertType<Equal<typeof statement, Codec<Statement>>>();
assertType<Equal<typeof createSchema, Codec<CreateSchema>>>();
assertType<Equal<typeof createTable, Codec<CreateTable>>>();
assertType<Equal<typeof createIndex, Codec<CreateIndex>>>();
assertType<
  Equal<
    Statement,
    | AlterTable
    | Begin
    | Commit
    | CreateIndex
    | CreateSchema
    | CreateTable
    | CreateTemporaryTable
    | CreateView
    | DropIndex
    | DropSchema
    | DropTable
    | DropView
    | Guard
    | Insert
  >
>();
assertType<Equal<typeof createView, Codec<CreateView>>>();
assertType<Equal<typeof query, Codec<Query>>>();
assertType<Equal<typeof grammar.query, Codec<Query>>>();
assertType<Equal<DuckdbStatementMembers["VIEW"], StatementMember<CreateView>>>();
assertType<Equal<CreateView["query"], Query>>();
assertType<Equal<Query["body"], QueryBody>>();
assertType<Equal<QueryBody, CompoundSelect | SelectCore>>();
assertType<Equal<FromItem, Join | TableReference>>();
assertType<Equal<ResultColumn, AllColumns | ExpressionColumn>>();
assertType<Equal<typeof grammar.createIndex, Codec<CreateIndex>>>();
assertType<Equal<DuckdbStatementMembers["INDEX"], StatementMember<CreateIndex>>>();
assertType<Equal<CreateIndex["terms"][number], IndexTerm>>();
assertType<Equal<IndexTerm, ColumnIndexTerm | ExpressionIndexTerm>>();

// The grammar's fields.
assertType<Equal<typeof grammar.columnAttribute, Codec<ColumnAttribute>>>();
assertType<Equal<typeof grammar.columnDefinition, Codec<ColumnDefinition>>>();
assertType<Equal<typeof grammar.tableElement, Codec<TableElement>>>();
assertType<Equal<typeof grammar.typeName, Codec<TypeName>>>();
assertType<Equal<typeof grammar.expression, Codec<Expression>>>();
assertType<Equal<typeof grammar.columnAttributes, DuckdbColumnAttributeMembers>>();
assertType<Equal<typeof grammar.tableConstraints, DuckdbTableConstraintMembers>>();
assertType<Equal<typeof grammar.statements, DuckdbStatementMembers>>();
assertType<Equal<DuckdbStatementMembers["SCHEMA"], StatementMember<CreateSchema>>>();
assertType<
  Equal<DuckdbStatementMembers["TABLE"], StatementMember<CreateTable | CreateTemporaryTable>>
>();
assertType<Equal<DuckdbStatementMembers["INSERT"], StatementMember<Insert>>>();
assertType<Equal<DuckdbStatementMembers["SELECT"], StatementMember<Guard>>>();

// Every attribute and constraint tag has a member, and every member writes its own tag.
assertType<Equal<keyof DuckdbColumnAttributeMembers, ColumnAttribute["_tag"]>>();
assertType<Equal<keyof DuckdbTableConstraintMembers, TableConstraint["_tag"]>>();
assertType<Equal<TableElement, ColumnDefinition | TableConstraint>>();

// Generated columns are virtual only; references and foreign keys carry optional targets.
assertType<Equal<GeneratedAttribute["storage"], "VIRTUAL">>();
assertType<Equal<ReferencesAttribute["column"], string | undefined>>();
assertType<Equal<ForeignKeyConstraint["referencedColumns"], readonly string[] | undefined>>();
assertType<Equal<CreateTable["schema"], string | undefined>>();
assertType<Equal<ColumnDefinition["type"], TypeName>>();

// The semantic primitive table is total over the primitive type names (ADR 0015 Decision 2).
assertType<Equal<keyof typeof primitiveMappings, PrimitiveTypeName>>();
