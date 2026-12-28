import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { fixedExtensionSchema } from "../model/extensions/declarations.ts";
import {
  encodeExtensionName,
  encodeExtensionVersion,
  readExtensionName,
  readExtensionSchema,
  readExtensionVersion,
  redundantOptions,
  rejectExtensionForms,
} from "./create-extension.ts";
import type { ExtensionVersion } from "./create-extension.ts";
import { functionType, isSpecialType, missingType, readArgument } from "./create-function.ts";
import type { FunctionType } from "./create-function.ts";
import {
  closeParen,
  columnList,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { encodeEnumDefinition, readEnumDefinition } from "./create-type.ts";
import { rejectAt, tokenStart } from "./expression/members.ts";
import { keyword, operator, punctuation } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { serialTypeName } from "./type-name.ts";
import type { TypeName } from "./type-name.ts";

/** `name type [NOT NULL] [PRIMARY KEY | UNIQUE]`. */
export interface ExternalColumn {
  readonly _tag: "Column";
  readonly key?: "PRIMARY KEY" | "UNIQUE";
  readonly name: string;
  readonly notNull?: true;
  readonly type: TypeName;
}

/** The table-level `PRIMARY KEY (columns)` or `UNIQUE (columns)`. */
export interface ExternalKey {
  readonly _tag: "PrimaryKey" | "Unique";
  readonly columns: readonly string[];
}

export type ExternalTableElement = ExternalColumn | ExternalKey;

/** `DECLARE EXTERNAL TABLE [schema.]name ( [element, …] )` (ADR 0024 Decision 2). */
export interface DeclareExternalTable {
  readonly _tag: "DeclareExternalTable";
  readonly elements: readonly ExternalTableElement[];
  readonly name: string;
  readonly schema?: string;
}

export interface ExternalFunctionArgument {
  readonly name?: string;
  readonly type: TypeName;
}

/**
 * `DECLARE EXTERNAL FUNCTION [schema.]name (arguments) RETURNS [SETOF] type [volatility]`
 * (ADR 0024 Decision 2). The AST keeps the written form, so formatting is a fixed point.
 */
export interface DeclareExternalFunction {
  readonly _tag: "DeclareExternalFunction";
  readonly arguments: readonly ExternalFunctionArgument[];
  readonly name: string;
  readonly returns: { readonly kind: "setof" | "type"; readonly type: FunctionType };
  readonly schema?: string;
  readonly volatility?: "IMMUTABLE" | "STABLE" | "VOLATILE";
}

/**
 * `DECLARE EXTERNAL EXTENSION name [WITH] SCHEMA schema [VERSION version]` (ADR 0026 Decision 2).
 * `SCHEMA` is left out only for an extension whose control file fixes it (ADR 0073 Decision 15.3).
 * The AST keeps the written form, so formatting is a fixed point.
 */
export interface DeclareExternalExtension {
  readonly _tag: "DeclareExternalExtension";
  readonly name: string;
  /** The name was written in quotes that it does not need. */
  readonly quoted?: true;
  readonly schema?: string;
  readonly version?: ExtensionVersion;
  readonly with?: true;
}

/** `DECLARE EXTERNAL TYPE schema.name AS ENUM ( [ 'label' [, …] ] )` (ADR 0028 Decision 1). */
export interface DeclareExternalType {
  readonly _tag: "DeclareExternalType";
  readonly labels: readonly string[];
  readonly name: string;
  readonly schema: string;
}

/** The codecs the external declarations are built from. */
export interface DeclareExternalRules {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

type Forms = readonly (readonly [Codec<void>, string])[];

const notYet = (what: string): string =>
  `supported syntax (${what} in an external declaration is not supported yet)`;

const rejectForms = (state: Reader, forms: Forms): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, what] of forms) {
      if (yield* peek(state, codec)) {
        return yield* rejectAt(state.cursor, notYet(what));
      }
    }
  });

const words = {
  declare: keyword("DECLARE"),
  extension: keyword("EXTENSION"),
  external: keyword("EXTERNAL"),
  function: keyword("FUNCTION"),
  notNull: phrase("NOT NULL"),
  primaryKey: phrase("PRIMARY KEY"),
  returns: keyword("RETURNS"),
  schema: keyword("SCHEMA"),
  setof: keyword("SETOF"),
  table: keyword("TABLE"),
  type: keyword("TYPE"),
  unique: keyword("UNIQUE"),
  version: keyword("VERSION"),
  with: keyword("WITH"),
};

const volatilities = [
  [keyword("IMMUTABLE"), "IMMUTABLE"],
  [keyword("STABLE"), "STABLE"],
  [keyword("VOLATILE"), "VOLATILE"],
] as const;

/** Clauses outside the declaration that can follow a column or a key. */
const rejectedClauses: Forms = [
  [keyword("DEFAULT"), "DEFAULT"],
  [keyword("CHECK"), "CHECK"],
  [keyword("REFERENCES"), "REFERENCES"],
  [phrase("GENERATED ALWAYS AS IDENTITY"), "identity"],
  [phrase("GENERATED BY DEFAULT AS IDENTITY"), "identity"],
  [keyword("GENERATED"), "GENERATED"],
  [keyword("COLLATE"), "COLLATE"],
  [keyword("NULL"), "NULL"],
  [keyword("CONSTRAINT"), "CONSTRAINT"],
  [keyword("DEFERRABLE"), "DEFERRABLE"],
  [phrase("NOT DEFERRABLE"), "DEFERRABLE"],
  [keyword("INITIALLY"), "DEFERRABLE"],
  [keyword("INCLUDE"), "INCLUDE"],
  [phrase("NULLS NOT DISTINCT"), "NULLS NOT DISTINCT"],
  [phrase("NULLS DISTINCT"), "NULLS DISTINCT"],
  [keyword("STORAGE"), "STORAGE"],
  [keyword("COMPRESSION"), "COMPRESSION"],
  [phrase("USING INDEX TABLESPACE"), "USING INDEX TABLESPACE"],
  [keyword("WITH"), "WITH (…) storage parameters"],
  [phrase("NOT VALID"), "NOT VALID"],
  [phrase("NO INHERIT"), "NO INHERIT"],
  [keyword("ENFORCED"), "ENFORCED"],
  [phrase("NOT ENFORCED"), "NOT ENFORCED"],
];

/** Clauses after a column's key, where the grammar allows nothing more. */
const rejectedAfterKey: Forms = [
  [words.notNull, "NOT NULL after a column key"],
  [words.primaryKey, "a second column key"],
  [words.unique, "a second column key"],
  ...rejectedClauses,
];

const openBracketOrParen = punctuation("(");

/** Elements outside the declaration. `exclude` alone is a column name. */
const rejectedElements: Forms = [
  [keyword("CONSTRAINT"), "CONSTRAINT"],
  [keyword("FOREIGN"), "FOREIGN KEY"],
  [phrase("EXCLUDE USING"), "EXCLUDE"],
  [
    make<void>({
      decode: (cursor) =>
        Effect.flatMap(keyword("EXCLUDE").decode(cursor), ({ next }) =>
          openBracketOrParen.decode(next),
        ),
      encode: () => Effect.succeed("EXCLUDE ("),
    }),
    "EXCLUDE",
  ],
  [keyword("CHECK"), "CHECK"],
  [keyword("LIKE"), "LIKE"],
];

/** Forms between `TABLE`, the name and the element list. */
const rejectedHeads: Forms = [
  [phrase("PARTITION OF"), "PARTITION OF"],
  [keyword("OF"), "OF type"],
  [keyword("AS"), "AS query"],
];

/** Table options after the element list. */
const rejectedTableOptions: Forms = [
  [keyword("INHERITS"), "INHERITS"],
  [phrase("PARTITION BY"), "PARTITION BY"],
  [keyword("USING"), "USING method"],
  [keyword("WITH"), "WITH (…) storage parameters"],
  [phrase("WITHOUT OIDS"), "WITHOUT OIDS"],
  [phrase("ON COMMIT"), "ON COMMIT"],
  [keyword("TABLESPACE"), "TABLESPACE"],
];

const rejectedModes: Forms = [
  [keyword("VARIADIC"), "VARIADIC"],
  [phrase("IN OUT"), "INOUT"],
  [keyword("INOUT"), "INOUT"],
  [keyword("OUT"), "OUT"],
  [keyword("IN"), "an IN argument mode"],
];

const rejectedArgumentDefaults: Forms = [
  [keyword("DEFAULT"), "an argument default"],
  [operator("="), "an argument default"],
];

/** Every function option but the volatility. */
const rejectedOptions: Forms = [
  [keyword("LANGUAGE"), "LANGUAGE"],
  [keyword("AS"), "AS"],
  [keyword("STRICT"), "STRICT"],
  [phrase("RETURNS NULL ON NULL INPUT"), "RETURNS NULL ON NULL INPUT"],
  [phrase("CALLED ON NULL INPUT"), "CALLED ON NULL INPUT"],
  [phrase("EXTERNAL SECURITY"), "SECURITY"],
  [keyword("SECURITY"), "SECURITY"],
  [keyword("PARALLEL"), "PARALLEL"],
  [keyword("COST"), "COST"],
  [keyword("ROWS"), "ROWS"],
  [keyword("SET"), "SET"],
  [keyword("WINDOW"), "WINDOW"],
  [phrase("NOT LEAKPROOF"), "LEAKPROOF"],
  [keyword("LEAKPROOF"), "LEAKPROOF"],
  [keyword("SUPPORT"), "SUPPORT"],
  [keyword("TRANSFORM"), "TRANSFORM"],
  [keyword("BEGIN"), "BEGIN ATOMIC"],
  [keyword("RETURN"), "RETURN"],
];

/** Reads `DECLARE EXTERNAL <kind>`; anything else fails uncommitted. */
const decodeHead = (state: Reader, kind: Codec<void>, expected: string) =>
  Effect.gen(function* () {
    const start = state.cursor;
    for (const codec of [words.declare, words.external, kind]) {
      if ((yield* take(state, codec)) === undefined) {
        return yield* Effect.fail(parseError(start, expected));
      }
    }
  });

const encodeTarget = (names: PostgresNames, value: QualifiedName) =>
  encodeQualifiedName(
    names,
    value.schema === undefined ? { name: value.name } : { name: value.name, schema: value.schema },
  );

/** Builds `DECLARE EXTERNAL EXTENSION`; `SCHEMA` is required and comes before `VERSION`. */
export const declareExternalExtensionRule = (
  names: PostgresNames,
): Codec<DeclareExternalExtension> =>
  located(
    "DeclareExternalExtension",
    make<DeclareExternalExtension>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* decodeHead(state, words.extension, "DECLARE EXTERNAL EXTENSION");
          yield* rejectForms(state, [[phrase("IF NOT EXISTS"), "IF NOT EXISTS"]]);
          const name = yield* readExtensionName(names, state);
          const withWord = (yield* take(state, words.with)) !== undefined;
          yield* rejectExtensionForms(state);
          let schema: string | undefined;
          if (fixedExtensionSchema(name.name) === undefined || (yield* peek(state, words.schema))) {
            yield* need(state, words.schema);
            schema = yield* readExtensionSchema(names, state);
          }
          yield* rejectExtensionForms(state);
          const version =
            (yield* take(state, words.version)) === undefined
              ? undefined
              : yield* readExtensionVersion(names, state);
          yield* rejectExtensionForms(state);
          for (const word of [words.schema, words.version]) {
            if (yield* peek(state, word)) {
              return yield* rejectAt(state.cursor, redundantOptions);
            }
          }
          return finish(state, {
            _tag: "DeclareExternalExtension" as const,
            ...name,
            ...(schema === undefined ? {} : { schema }),
            ...(version === undefined ? {} : { version }),
            ...(withWord ? { with: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value.schema !== "string" && fixedExtensionSchema(value.name) === undefined) {
            return yield* encodeError("DECLARE EXTERNAL EXTENSION needs a schema");
          }
          return [
            `DECLARE EXTERNAL EXTENSION ${yield* encodeExtensionName(names, value)}`,
            ...(value.with === true ? ["WITH"] : []),
            ...(value.schema === undefined
              ? []
              : [`SCHEMA ${yield* names.columnId.encode(value.schema)}`]),
            ...(value.version === undefined
              ? []
              : [`VERSION ${yield* encodeExtensionVersion(names, value.version)}`]),
          ].join(" ");
        }),
    }),
  );

/** `DECLARE EXTERNAL PUBLICATION name` (ADR 0073 Decision 17.2). */
export interface DeclareExternalPublication {
  readonly _tag: "DeclareExternalPublication";
  readonly name: string;
}

/** `DECLARE EXTERNAL FOREIGN DATA WRAPPER name` (ADR 0073 Decision 17.2). */
export interface DeclareExternalForeignDataWrapper {
  readonly _tag: "DeclareExternalForeignDataWrapper";
  readonly name: string;
}

/** `DECLARE EXTERNAL SERVER name` (ADR 0073 Decision 17.2). */
export interface DeclareExternalServer {
  readonly _tag: "DeclareExternalServer";
  readonly name: string;
}

/** `DECLARE EXTERNAL ROLE name` (ADR 0074 Decision 3.1). */
export interface DeclareExternalRole {
  readonly _tag: "DeclareExternalRole";
  readonly name: string;
}

/** `DECLARE EXTERNAL DATABASE name` (ADR 0074 Decision 8.1). */
export interface DeclareExternalDatabase {
  readonly _tag: "DeclareExternalDatabase";
  readonly name: string;
}

/** `DECLARE EXTERNAL TABLESPACE name` (ADR 0074 Decision 8.2). */
export interface DeclareExternalTablespace {
  readonly _tag: "DeclareExternalTablespace";
  readonly name: string;
}

const ifNotExists: Forms = [[phrase("IF NOT EXISTS"), "IF NOT EXISTS"]];

/** The clauses of each database-wide kind that a declaration cannot carry (Decision 17.2). */
const rejectedPublication: Forms = [
  [keyword("FOR"), "FOR …"],
  [keyword("WITH"), "WITH (…)"],
];
const rejectedWrapper: Forms = [
  [phrase("NO HANDLER"), "NO HANDLER"],
  [keyword("HANDLER"), "HANDLER"],
  [phrase("NO VALIDATOR"), "NO VALIDATOR"],
  [keyword("VALIDATOR"), "VALIDATOR"],
  [keyword("OPTIONS"), "OPTIONS"],
];
const rejectedServer: Forms = [
  [keyword("TYPE"), "TYPE"],
  [keyword("VERSION"), "VERSION"],
  [phrase("FOREIGN DATA WRAPPER"), "FOREIGN DATA WRAPPER"],
  [keyword("OPTIONS"), "OPTIONS"],
];

/** Builds a declaration of a name: `DECLARE EXTERNAL <words> name`. */
const nameDeclarationRule = <Tag extends string>(
  names: PostgresNames,
  tag: Tag,
  words_: string,
  rejected: Forms,
): Codec<{ readonly _tag: Tag; readonly name: string }> => {
  const kind = phrase(words_);
  return located(
    tag,
    make<{ readonly _tag: Tag; readonly name: string }>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* decodeHead(state, kind, `DECLARE EXTERNAL ${words_}`);
          yield* rejectForms(state, ifNotExists);
          const name = yield* need(state, names.columnId);
          yield* rejectForms(state, rejected);
          return finish(state, { _tag: tag, name });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          return `DECLARE EXTERNAL ${words_} ${yield* names.columnId.encode(value.name)}`;
        }),
    }),
  );
};

/** Builds `DECLARE EXTERNAL PUBLICATION`. */
export const declareExternalPublicationRule = (names: PostgresNames) =>
  nameDeclarationRule(names, "DeclareExternalPublication", "PUBLICATION", rejectedPublication);

/** Builds `DECLARE EXTERNAL FOREIGN DATA WRAPPER`. */
export const declareExternalForeignDataWrapperRule = (names: PostgresNames) =>
  nameDeclarationRule(
    names,
    "DeclareExternalForeignDataWrapper",
    "FOREIGN DATA WRAPPER",
    rejectedWrapper,
  );

/** Builds `DECLARE EXTERNAL SERVER`. */
export const declareExternalServerRule = (names: PostgresNames) =>
  nameDeclarationRule(names, "DeclareExternalServer", "SERVER", rejectedServer);

/** The clauses of a cluster-wide declaration that it cannot carry (ADR 0074 Decisions 3.1, 8.1, 8.2). */
const rejectedRole: Forms = [
  [keyword("WITH"), "WITH"],
  [phrase("IN ROLE"), "IN ROLE"],
  [phrase("IN GROUP"), "IN GROUP"],
  [keyword("LOGIN"), "LOGIN"],
  [keyword("PASSWORD"), "PASSWORD"],
];
const rejectedDatabase: Forms = [
  [keyword("WITH"), "WITH"],
  [keyword("OWNER"), "OWNER"],
  [keyword("TEMPLATE"), "TEMPLATE"],
  [keyword("ENCODING"), "ENCODING"],
];
const rejectedTablespace: Forms = [
  [keyword("OWNER"), "OWNER"],
  [keyword("LOCATION"), "LOCATION"],
  [keyword("WITH"), "WITH"],
];

/** Builds `DECLARE EXTERNAL ROLE`. */
export const declareExternalRoleRule = (names: PostgresNames) =>
  nameDeclarationRule(names, "DeclareExternalRole", "ROLE", rejectedRole);

/** Builds `DECLARE EXTERNAL DATABASE`. */
export const declareExternalDatabaseRule = (names: PostgresNames) =>
  nameDeclarationRule(names, "DeclareExternalDatabase", "DATABASE", rejectedDatabase);

/** Builds `DECLARE EXTERNAL TABLESPACE`. */
export const declareExternalTablespaceRule = (names: PostgresNames) =>
  nameDeclarationRule(names, "DeclareExternalTablespace", "TABLESPACE", rejectedTablespace);

const unqualifiedType = "a schema-qualified name (an external type must be qualified)";

/** Builds `DECLARE EXTERNAL TYPE … AS ENUM`; the name must be qualified. */
export const declareExternalTypeRule = (names: PostgresNames): Codec<DeclareExternalType> =>
  located(
    "DeclareExternalType",
    make<DeclareExternalType>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* decodeHead(state, words.type, "DECLARE EXTERNAL TYPE");
          yield* rejectForms(state, [[phrase("IF NOT EXISTS"), "IF NOT EXISTS"]]);
          const at = yield* tokenStart(state.cursor);
          const { name, schema } = yield* decodeQualifiedName(names, state);
          if (schema === undefined) {
            return yield* rejectAt(at, unqualifiedType);
          }
          const labels = yield* readEnumDefinition(state);
          return finish(state, { _tag: "DeclareExternalType" as const, labels, name, schema });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value.schema !== "string") {
            return yield* encodeError("DECLARE EXTERNAL TYPE needs a schema-qualified name");
          }
          const target = yield* encodeTarget(names, value);
          return `DECLARE EXTERNAL TYPE ${target} ${yield* encodeEnumDefinition(value.labels)}`;
        }),
    }),
  );

/** Builds `DECLARE EXTERNAL TABLE`; the clauses outside ADR 0024 Decision 2 are rejected by name. */
export const declareExternalTableRule = ({
  names,
  typeName,
}: DeclareExternalRules): Codec<DeclareExternalTable> => {
  const columns = columnList(names);

  const decodeColumn = (state: Reader): Effect.Effect<ExternalColumn, ParseError> =>
    Effect.gen(function* () {
      const name = yield* need(state, names.columnId);
      const at = yield* tokenStart(state.cursor);
      if ((yield* take(state, serialTypeName)) !== undefined) {
        return yield* rejectAt(at, notYet("a serial type"));
      }
      const type = yield* need(state, typeName);
      yield* rejectForms(state, rejectedClauses);
      const notNull = (yield* take(state, words.notNull)) !== undefined;
      yield* rejectForms(state, rejectedClauses);
      const key =
        (yield* take(state, words.primaryKey)) !== undefined
          ? ("PRIMARY KEY" as const)
          : (yield* take(state, words.unique)) !== undefined
            ? ("UNIQUE" as const)
            : undefined;
      if (key !== undefined) {
        yield* rejectForms(state, rejectedAfterKey);
      }
      return {
        _tag: "Column" as const,
        ...(key === undefined ? {} : { key }),
        name,
        ...(notNull ? { notNull: true as const } : {}),
        type,
      };
    });

  const element = located(
    "ExternalElement",
    make<ExternalTableElement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* rejectForms(state, rejectedElements);
          const tag =
            (yield* take(state, words.primaryKey)) !== undefined
              ? ("PrimaryKey" as const)
              : (yield* take(state, words.unique)) !== undefined
                ? ("Unique" as const)
                : undefined;
          if (tag === undefined) {
            return finish(state, yield* decodeColumn(state));
          }
          yield* rejectForms(state, rejectedClauses);
          const list = yield* need(state, columns);
          yield* rejectForms(state, rejectedClauses);
          return finish(state, { _tag: tag, columns: list });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value._tag === "PrimaryKey" || value._tag === "Unique") {
            const keyword = value._tag === "PrimaryKey" ? "PRIMARY KEY" : "UNIQUE";
            return `${keyword} ${yield* columns.encode(value.columns)}`;
          }
          if (value._tag !== "Column") {
            return yield* encodeError("Unknown external table element");
          }
          if (value.key !== undefined && value.key !== "PRIMARY KEY" && value.key !== "UNIQUE") {
            return yield* encodeError("A column key is PRIMARY KEY or UNIQUE");
          }
          return [
            yield* names.columnId.encode(value.name),
            yield* typeName.encode(value.type),
            ...(value.notNull === true ? ["NOT NULL"] : []),
            ...(value.key === undefined ? [] : [value.key]),
          ].join(" ");
        }),
    }),
  );

  return located(
    "DeclareExternalTable",
    make<DeclareExternalTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* decodeHead(state, words.table, "DECLARE EXTERNAL TABLE");
          yield* rejectForms(state, [[phrase("IF NOT EXISTS"), "IF NOT EXISTS"]]);
          const { name, schema } = yield* decodeQualifiedName(names, state);
          yield* rejectForms(state, rejectedHeads);
          yield* need(state, openParen);
          const elements: ExternalTableElement[] = [];
          if ((yield* take(state, closeParen)) === undefined) {
            do {
              elements.push(yield* need(state, element));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
          }
          yield* rejectForms(state, rejectedTableOptions);
          return finish(state, {
            _tag: "DeclareExternalTable" as const,
            elements,
            name,
            ...(schema === undefined ? {} : { schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.elements)) {
            return yield* encodeError("DECLARE EXTERNAL TABLE needs an element list");
          }
          const target = yield* encodeTarget(names, value);
          const elements: string[] = [];
          for (const item of value.elements) {
            elements.push(`  ${yield* element.encode(item)}`);
          }
          const body = elements.length === 0 ? "()" : `(\n${elements.join(",\n")}\n)`;
          return `DECLARE EXTERNAL TABLE ${target} ${body}`;
        }),
    }),
  );
};

/** Builds `DECLARE EXTERNAL FUNCTION`; the forms outside ADR 0024 Decision 2 are rejected by name. */
export const declareExternalFunctionRule = ({
  names,
  typeName,
}: DeclareExternalRules): Codec<DeclareExternalFunction> => {
  const argumentType = functionType(typeName);
  const resultType = functionType(typeName);
  const setofType = functionType(typeName);

  /** Rejects the forms of a type that a declaration cannot carry. */
  const checkType = (type: FunctionType): string | undefined =>
    isSpecialType(type) && type.name === "record"
      ? "a record result"
      : (type as TypeName).modifiers === undefined
        ? undefined
        : "a type modifier";

  const decodeArgument = (state: Reader): Effect.Effect<ExternalFunctionArgument, ParseError> =>
    Effect.gen(function* () {
      yield* rejectForms(state, rejectedModes);
      const probe: Reader = { cursor: state.cursor, nodes: [] };
      if ((yield* take(probe, names.columnId)) !== undefined) {
        yield* rejectForms(probe, rejectedModes);
      }
      const at = yield* tokenStart(state.cursor);
      const argument = yield* readArgument(state, names, argumentType);
      const problem = checkType(argument.type);
      if (problem !== undefined) {
        return yield* rejectAt(at, notYet(problem));
      }
      yield* rejectForms(state, rejectedArgumentDefaults);
      return argument;
    });

  const decodeResult = (
    state: Reader,
  ): Effect.Effect<DeclareExternalFunction["returns"], ParseError> =>
    Effect.gen(function* () {
      yield* rejectForms(state, rejectedOptions);
      yield* need(state, words.returns);
      yield* rejectForms(state, [[words.table, "RETURNS TABLE"]]);
      const kind =
        (yield* take(state, words.setof)) === undefined ? ("type" as const) : ("setof" as const);
      const at = yield* tokenStart(state.cursor);
      const found = yield* take(state, kind === "setof" ? setofType : resultType);
      if (found === undefined) {
        return yield* missingType(state);
      }
      const problem = checkType(found.value);
      if (problem !== undefined) {
        return yield* rejectAt(at, notYet(problem));
      }
      return { kind, type: found.value };
    });

  const encodeType = (type: FunctionType, codec: Codec<FunctionType>) =>
    Effect.suspend((): Effect.Effect<string, EncodeError> => {
      const problem = checkType(type);
      return problem === undefined
        ? (codec.encode(type) as Effect.Effect<string, EncodeError>)
        : encodeError(`${problem} in an external declaration is not supported yet`);
    });

  return located(
    "DeclareExternalFunction",
    make<DeclareExternalFunction>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* decodeHead(state, words.function, "DECLARE EXTERNAL FUNCTION");
          yield* rejectForms(state, [[phrase("IF NOT EXISTS"), "IF NOT EXISTS"]]);
          const { name, schema } = yield* decodeQualifiedName(names, state);
          yield* need(state, openParen);
          const parameters: ExternalFunctionArgument[] = [];
          if ((yield* take(state, closeParen)) === undefined) {
            do {
              parameters.push(yield* decodeArgument(state));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
          }
          const returns = yield* decodeResult(state);
          let volatility: DeclareExternalFunction["volatility"];
          for (const [codec, value] of volatilities) {
            if ((yield* take(state, codec)) !== undefined) {
              volatility = value;
              break;
            }
          }
          if (volatility !== undefined) {
            yield* rejectForms(
              state,
              volatilities.map(([codec]) => [codec, "a second volatility"] as const),
            );
          }
          yield* rejectForms(state, rejectedOptions);
          return finish(state, {
            _tag: "DeclareExternalFunction" as const,
            arguments: parameters,
            name,
            returns,
            ...(schema === undefined ? {} : { schema }),
            ...(volatility === undefined ? {} : { volatility }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.arguments)) {
            return yield* encodeError("DECLARE EXTERNAL FUNCTION needs an argument list");
          }
          const target = yield* encodeTarget(names, value);
          const args: string[] = [];
          for (const argument of value.arguments) {
            const type = yield* encodeType(argument.type, argumentType);
            args.push(
              argument.name === undefined
                ? type
                : `${yield* names.columnId.encode(argument.name)} ${type}`,
            );
          }
          const { kind, type } = value.returns;
          if (kind !== "type" && kind !== "setof") {
            return yield* encodeError("Unknown function result");
          }
          const result = yield* encodeType(type, kind === "setof" ? setofType : resultType);
          if (
            value.volatility !== undefined &&
            !volatilities.some(([, word]) => word === value.volatility)
          ) {
            return yield* encodeError("Unknown volatility");
          }
          return [
            `DECLARE EXTERNAL FUNCTION ${target}(${args.join(", ")})`,
            `RETURNS ${kind === "setof" ? "SETOF " : ""}${result}`,
            ...(value.volatility === undefined ? [] : [value.volatility]),
          ].join(" ");
        }),
    }),
  );
};
