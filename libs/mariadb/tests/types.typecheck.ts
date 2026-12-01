// Compile-only checks, run by `tsc` (pnpm check:types); not a test file.
import type { Codec } from "@uncutsql/codec";
import type {
  ColumnAttribute,
  ColumnDefinition,
  CreateDatabase,
  CreateIndex,
  CreateTable,
  CreateView,
  Expression,
  MysqlGrammar,
  Query,
  Statement,
  TableElement,
} from "@uncutsql/mysql";

import type {
  columnAttribute,
  columnDefinition,
  createDatabase,
  createIndex,
  createTable,
  createView,
  expression,
  grammar,
  MariadbGrammar,
  query,
  schema,
  tableElement,
} from "../src/index.ts";
import { mariadbGrammar } from "../src/index.ts";
import type { skipMariadbTrivia, trivia } from "../src/tokens.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T => true as T;

// The MariaDB grammar has MySQL's record type: the same AST, built from other hooks.
assertType<Equal<MariadbGrammar, MysqlGrammar>>();
assertType<Equal<typeof grammar, MysqlGrammar>>();
assertType<Equal<ReturnType<typeof mariadbGrammar>, MysqlGrammar>>();

// mariadbGrammar takes no overrides.
// @ts-expect-error -- the MariaDB assembly is not itself a hook point.
mariadbGrammar({ trivia: (base: never) => base });

// The published codecs have the documented AST types.
assertType<Equal<typeof schema, Codec<readonly Statement[]>>>();
assertType<Equal<typeof createDatabase, Codec<CreateDatabase>>>();
assertType<Equal<typeof createTable, Codec<CreateTable>>>();
assertType<Equal<typeof createIndex, Codec<CreateIndex>>>();
assertType<Equal<typeof createView, Codec<CreateView>>>();
assertType<Equal<typeof query, Codec<Query>>>();
assertType<Equal<typeof expression, Codec<Expression>>>();
assertType<Equal<typeof columnDefinition, Codec<ColumnDefinition>>>();
assertType<Equal<typeof columnAttribute, Codec<ColumnAttribute>>>();
assertType<Equal<typeof tableElement, Codec<TableElement>>>();

// The tokens entry point.
assertType<Equal<typeof trivia, Codec<void>>>();
assertType<Equal<typeof skipMariadbTrivia, (source: string, offset: number) => number>>();
