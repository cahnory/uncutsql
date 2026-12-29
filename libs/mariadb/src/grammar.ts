import type { Codec } from "@uncutsql/codec";
import { mysqlGrammar, rejectingMember } from "@uncutsql/mysql";
import type {
  ColumnAttribute,
  ColumnDefinition,
  CreateDatabase,
  CreateIndex,
  CreateTable,
  CreateView,
  DeclareExternalTable,
  Expression,
  MysqlCastTypes,
  MysqlColumnAttributeMembers,
  MysqlColumnCombination,
  MysqlColumnCombinations,
  MysqlDataStatementCodecs,
  MysqlGrammar,
  MysqlIndexTypes,
  MysqlKeyPartMembers,
  MysqlLexicon,
  MysqlTypeNameMembers,
  Query,
  Statement,
  TableElement,
} from "@uncutsql/mysql";

import { nonReservedKeywords, reservedKeywords } from "./lexer/keywords.ts";
import { withMariadbComments } from "./lexer/trivia.ts";

/** The codecs of one MariaDB grammar: MySQL's record, built from MariaDB's hooks. */
export type MariadbGrammar = MysqlGrammar;

// The committed errors of the MariaDB subset (ADR 0012 Decision 3 and its probe results).

/** Row 8: the types MariaDB adds to MySQL's closed list. */
export const mariadbOnlyTypeMessage = (name: string): string =>
  `${name} is not supported yet: it is a MariaDB-only type`;

/** Row 9: MariaDB's JSON is an alias, which the subset does not model yet. */
export const jsonTypeMessage =
  "MariaDB stores JSON as LONGTEXT COLLATE utf8mb4_bin with an implicit JSON_VALID check; " +
  "declare that column and a named CHECK (JSON_VALID(…))";

/** Row 17: MariaDB's grammar has no functional key part. */
export const functionalKeyPartMessage =
  "functional key parts are not supported: MariaDB indexes columns, not expressions";

/** MYF-03: external declarations are a MySQL-only capability in this roadmap. */
export const externalTableMessage = "DECLARE EXTERNAL TABLE is not supported yet by MariaDB";

/** The data statements are a MySQL-only capability. */
const dataStatementMessage = (verb: string): string => `${verb} is not supported yet by MariaDB`;

/** P11: a generated column is always nullable and cannot be a primary key. */
export const generatedColumnMessage =
  "NULL, NOT NULL and PRIMARY KEY are not supported on a generated column: MariaDB refuses them";

/** P12: MariaDB names a column check after its column. */
export const namedColumnCheckMessage =
  "CONSTRAINT before a column CHECK is not supported: MariaDB names a column check after its " +
  "column; declare a named table CHECK instead";

/** P12: MariaDB takes at most one check per column. */
export const secondColumnCheckMessage =
  "a second column CHECK is not supported: MariaDB takes one per column; combine them with AND " +
  "or declare a table CHECK";

const lexicon = (): MysqlLexicon => ({
  keywords: new Set([...reservedKeywords, ...nonReservedKeywords]),
  reserved: new Set(reservedKeywords),
});

const typeNames = (base: MysqlTypeNameMembers): MysqlTypeNameMembers => ({
  ...base,
  inet4: { _tag: "Rejected", message: mariadbOnlyTypeMessage("INET4") },
  inet6: { _tag: "Rejected", message: mariadbOnlyTypeMessage("INET6") },
  json: { _tag: "Rejected", message: jsonTypeMessage },
  uuid: { _tag: "Rejected", message: mariadbOnlyTypeMessage("UUID") },
});

/** P7: `CAST` takes no `JSON`, `REAL` or `YEAR`, and `FLOAT` no precision. */
const castTypes = ({ json, real, year, ...rest }: MysqlCastTypes): MysqlCastTypes => {
  void [json, real, year];
  return { ...rest, float: "none" };
};

/** ADR 0021 Decision 2: MariaDB keeps `USING HASH` (probes I1, I2, I4). */
const indexTypes = (base: MysqlIndexTypes): MysqlIndexTypes => ({
  ...base,
  HASH: { _tag: "Accepted" },
});

const keyParts = (base: MysqlKeyPartMembers): MysqlKeyPartMembers => ({
  ...base,
  Expression: rejectingMember(base.Expression, functionalKeyPartMessage),
});

const externalTable = (base: Codec<DeclareExternalTable>): Codec<DeclareExternalTable> =>
  rejectingMember(base, externalTableMessage);

const dataStatements = (base: MysqlDataStatementCodecs): MysqlDataStatementCodecs => ({
  delete: rejectingMember(base.delete, dataStatementMessage("DELETE")),
  insert: rejectingMember(base.insert, dataStatementMessage("INSERT")),
  truncate: rejectingMember(base.truncate, dataStatementMessage("TRUNCATE")),
  update: rejectingMember(base.update, dataStatementMessage("UPDATE")),
});

const columnAttributes = (base: MysqlColumnAttributeMembers): MysqlColumnAttributeMembers => ({
  ...base,
  ConstraintCheck: rejectingMember(base.ConstraintCheck, namedColumnCheckMessage),
});

/** P11: no NULL, NOT NULL or PRIMARY KEY after `AS (…)` (MySQL's rule puts `AS` first). */
const plainGenerated: MysqlColumnCombination = (preceding, next) =>
  preceding.some(({ _tag }) => _tag === "Generated") &&
  (next._tag === "Null" || next._tag === "NotNull" || next._tag === "PrimaryKey")
    ? generatedColumnMessage
    : undefined;

/** P12: at most one column CHECK. */
const oneCheck: MysqlColumnCombination = (preceding, next) =>
  next._tag === "Check" && preceding.some(({ _tag }) => _tag === "Check")
    ? secondColumnCheckMessage
    : undefined;

const columnCombinations = (base: MysqlColumnCombinations): MysqlColumnCombinations => [
  ...base,
  plainGenerated,
  oneCheck,
];

/**
 * Builds an independent MariaDB 12.3 grammar: MySQL's assembly with MariaDB's comment rules,
 * keywords, type names, cast types, index types, key parts, column attribute rules and
 * `DROP CONSTRAINT`. Each call builds its own frozen record of codecs; nothing is registered or
 * shared.
 */
export const mariadbGrammar = (): MariadbGrammar =>
  mysqlGrammar({
    castTypes,
    columnAttributes,
    columnCombinations,
    dataStatements,
    dropConstraint: true,
    externalTable,
    indexTypes,
    keyParts,
    lexicon,
    trivia: withMariadbComments,
    typeNames,
  });

/** The default grammar. The published codecs are its fields. */
export const grammar: MariadbGrammar = mariadbGrammar();

/** The expression of the default grammar. */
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
