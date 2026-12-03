import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeError } from "../expression/members.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import { serialSpelling, serialTypeName } from "../type-name.ts";
import type { SerialTypeName, TypeName } from "../type-name.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  phrase,
  reader,
  rejectForms,
  take,
} from "./clauses.ts";
import type { Reader } from "./clauses.ts";
import type {
  ColumnConstraint,
  ColumnDefinition,
  CreateTable,
  CreateTemporaryTable,
  TableConstraint,
  TableElement,
} from "./types.ts";

/** The codecs a column definition is built from. */
export interface ColumnDefinitionRules {
  readonly columnConstraint: Codec<ColumnConstraint>;
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

/** The codecs CREATE TABLE is built from. */
export interface CreateTableRules {
  readonly columnDefinition: Codec<ColumnDefinition>;
  readonly names: PostgresNames;
  readonly tableConstraint: Codec<TableConstraint>;
}

const words = {
  collate: keyword("COLLATE"),
  create: keyword("CREATE"),
  ifNotExists: phrase("IF NOT EXISTS"),
  onCommitDrop: phrase("ON COMMIT DROP"),
  table: keyword("TABLE"),
  temp: keyword("TEMP"),
  temporary: keyword("TEMPORARY"),
};

/** Forms of a temporary table that no statement of a generated script needs. */
const rejectedTemporaryHeads: readonly (readonly [Codec<void>, string])[] = [
  [phrase("IF NOT EXISTS"), "CREATE TEMPORARY TABLE IF NOT EXISTS"],
];

/** Column options between the type and the constraints, outside the subset. */
const rejectedColumnOptions: readonly (readonly [Codec<void>, string])[] = [
  [keyword("STORAGE"), "STORAGE"],
  [keyword("COMPRESSION"), "COMPRESSION"],
];

/** `name type [COLLATE collation] [constraint …]`. */
export const columnDefinitionRule = ({
  columnConstraint,
  names,
  typeName,
}: ColumnDefinitionRules): Codec<ColumnDefinition> =>
  located(
    "ColumnDefinition",
    make<ColumnDefinition>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const name = (yield* take(state, names.columnId))?.value;
          if (name === undefined) {
            return yield* Effect.fail(parseError(cursor, "column definition"));
          }
          const serial = yield* take(state, serialTypeName);
          const type = serial?.value ?? (yield* need(state, typeName));
          yield* rejectForms(state, rejectedColumnOptions);
          const collation =
            (yield* take(state, words.collate)) === undefined
              ? undefined
              : yield* need(state, names.columnId);
          const constraints: ColumnConstraint[] = [];
          while (true) {
            const constraint = yield* take(state, columnConstraint);
            if (constraint === undefined) {
              break;
            }
            constraints.push(constraint.value);
          }
          return finish(state, {
            _tag: "ColumnDefinition" as const,
            ...(collation === undefined ? {} : { collation }),
            constraints,
            name,
            type,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.constraints)) {
            return yield* encodeError("A column definition needs a constraint list");
          }
          const parts = [
            yield* names.columnId.encode(value.name),
            yield* serialSpelling(value.type) === undefined
              ? typeName.encode(value.type as TypeName)
              : serialTypeName.encode(value.type as SerialTypeName),
          ];
          if (value.collation !== undefined) {
            parts.push(`COLLATE ${yield* names.columnId.encode(value.collation)}`);
          }
          for (const constraint of value.constraints) {
            parts.push(yield* columnConstraint.encode(constraint));
          }
          return parts.join(" ");
        }),
    }),
  );

/** Forms between CREATE and TABLE, outside the subset. */
const rejectedPersistence: readonly (readonly [Codec<void>, string])[] = [
  [keyword("TEMPORARY"), "TEMPORARY"],
  [keyword("TEMP"), "TEMPORARY"],
  [keyword("LOCAL"), "TEMPORARY"],
  [keyword("GLOBAL"), "TEMPORARY"],
  [keyword("UNLOGGED"), "UNLOGGED"],
];

/** Forms between the name and the element list, outside the subset. */
const rejectedHeads: readonly (readonly [Codec<void>, string])[] = [
  [keyword("OF"), "OF type"],
  [phrase("PARTITION OF"), "PARTITION OF"],
  [keyword("AS"), "CREATE TABLE AS"],
];

/** Elements outside the subset. */
const rejectedElements: readonly (readonly [Codec<void>, string])[] = [[keyword("LIKE"), "LIKE"]];

/** Table options after the element list, outside the subset. */
const rejectedOptions: readonly (readonly [Codec<void>, string])[] = [
  [keyword("INHERITS"), "INHERITS"],
  [phrase("PARTITION BY"), "PARTITION BY"],
  [keyword("USING"), "USING method"],
  [keyword("WITH"), "WITH (…) storage parameters"],
  [phrase("WITHOUT OIDS"), "WITHOUT OIDS"],
  [phrase("ON COMMIT"), "ON COMMIT"],
  [keyword("TABLESPACE"), "TABLESPACE"],
];

const tableElementRule = ({
  columnDefinition,
  tableConstraint,
}: CreateTableRules): Codec<TableElement> =>
  make<TableElement>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* rejectForms(state, rejectedElements);
        const constraint = yield* take(state, tableConstraint);
        const value = constraint?.value ?? (yield* need(state, columnDefinition));
        return finish(state, value);
      }),
    encode: (value) =>
      value._tag === "ColumnDefinition"
        ? columnDefinition.encode(value)
        : tableConstraint.encode(value),
  });

/** `[schema.]name ( element [, …] )`, after `TABLE [IF NOT EXISTS]`. */
const readDefinition = (names: PostgresNames, element: Codec<TableElement>, state: Reader) =>
  Effect.gen(function* () {
    const target = yield* decodeQualifiedName(names, state);
    yield* rejectForms(state, rejectedHeads);
    yield* need(state, openParen);
    const elements: TableElement[] = [];
    if ((yield* take(state, closeParen)) === undefined) {
      do {
        elements.push(yield* need(state, element));
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
    }
    return { ...target, elements };
  });

/**
 * `CREATE TABLE [IF NOT EXISTS] [schema.]name ( element [, …] )`, where an element is a table
 * constraint or a column definition and the list may be empty. The forms of ADR 0003
 * Decision 3's Out list are rejected with committed errors.
 */
export const createTableRule = (rules: CreateTableRules): Codec<CreateTable> => {
  const { names } = rules;
  const element = tableElementRule(rules);
  return located(
    "CreateTable",
    make<CreateTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TABLE"));
          }
          yield* rejectForms(state, rejectedPersistence);
          if ((yield* take(state, words.table)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TABLE"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const { elements, name, schema } = yield* readDefinition(names, element, state);
          yield* rejectForms(state, rejectedOptions);
          return finish(state, {
            _tag: "CreateTable" as const,
            elements,
            ifNotExists,
            name,
            ...(schema === undefined ? {} : { schema }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.elements)) {
            return yield* encodeError("CREATE TABLE needs an element list");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          const elements: string[] = [];
          for (const item of value.elements) {
            elements.push(`  ${yield* element.encode(item)}`);
          }
          const body = elements.length === 0 ? "()" : `(\n${elements.join(",\n")}\n)`;
          return `CREATE TABLE ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${target} ${body}`;
        }),
    }),
  );
};

/**
 * `CREATE TEMPORARY | TEMP TABLE [schema.]name ( element [, …] ) [ON COMMIT DROP]` (ADR 0036
 * Decision 4). `createTable` writes the definition.
 */
export const temporaryTableRule = (
  rules: CreateTableRules,
  createTable: Codec<CreateTable>,
): Codec<CreateTemporaryTable> => {
  const { names } = rules;
  const element = tableElementRule(rules);
  return located(
    "CreateTemporaryTable",
    make<CreateTemporaryTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TEMPORARY TABLE"));
          }
          const temp = (yield* take(state, words.temp)) !== undefined;
          if (
            (!temp && (yield* take(state, words.temporary)) === undefined) ||
            (yield* take(state, words.table)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE TEMPORARY TABLE"));
          }
          yield* rejectForms(state, rejectedTemporaryHeads);
          const { elements, name, schema } = yield* readDefinition(names, element, state);
          const onCommitDrop = (yield* take(state, words.onCommitDrop)) !== undefined;
          yield* rejectForms(state, rejectedOptions);
          return finish(state, {
            _tag: "CreateTemporaryTable" as const,
            ...(temp ? { keyword: "TEMP" as const } : {}),
            ...(onCommitDrop ? { onCommitDrop: true as const } : {}),
            table: {
              _tag: "CreateTable" as const,
              elements,
              ifNotExists: false,
              name,
              ...(schema === undefined ? {} : { schema }),
            },
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.table.ifNotExists !== false) {
            return yield* encodeError("CREATE TEMPORARY TABLE IF NOT EXISTS is not supported yet");
          }
          const definition = yield* createTable.encode(value.table);
          return `CREATE ${value.keyword ?? "TEMPORARY"}${definition.slice("CREATE".length)}${value.onCommitDrop === true ? " ON COMMIT DROP" : ""}`;
        }),
    }),
  );
};
