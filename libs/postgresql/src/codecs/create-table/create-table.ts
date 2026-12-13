import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import { serialSpelling, serialTypeName } from "../type-name.ts";
import type { SerialTypeName, TypeName } from "../type-name.ts";
import {
  closeParen,
  comma,
  decodeColumnSetting,
  decodeQualifiedName,
  encodeColumnSetting,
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
import { storageClauseCodecs } from "./storage-clauses.ts";
import type { StorageClauseCodecs } from "./storage-clauses.ts";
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
  compression: keyword("COMPRESSION"),
  create: keyword("CREATE"),
  global: keyword("GLOBAL"),
  ifNotExists: phrase("IF NOT EXISTS"),
  inherits: keyword("INHERITS"),
  local: keyword("LOCAL"),
  storage: keyword("STORAGE"),
  table: keyword("TABLE"),
  temp: keyword("TEMP"),
  temporary: keyword("TEMPORARY"),
  unlogged: keyword("UNLOGGED"),
};

/** Forms of a temporary table that no statement of a generated script needs. */
const rejectedTemporaryHeads: readonly (readonly [Codec<void>, string])[] = [
  [phrase("IF NOT EXISTS"), "CREATE TEMPORARY TABLE IF NOT EXISTS"],
];

/** `name type [STORAGE mode] [COMPRESSION method] [COLLATE collation] [constraint …]`. */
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
          const storage =
            (yield* take(state, words.storage)) === undefined
              ? undefined
              : yield* decodeColumnSetting(names, state);
          const compression =
            (yield* take(state, words.compression)) === undefined
              ? undefined
              : yield* decodeColumnSetting(names, state);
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
            ...(compression === undefined ? {} : { compression }),
            constraints,
            name,
            ...(storage === undefined ? {} : { storage }),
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
          if (value.storage !== undefined) {
            parts.push(`STORAGE ${yield* encodeColumnSetting(names, value.storage, false)}`);
          }
          if (value.compression !== undefined) {
            parts.push(`COMPRESSION ${yield* encodeColumnSetting(names, value.compression, true)}`);
          }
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

/** Forms between the name and the element list, outside the subset. */
const rejectedHeads: readonly (readonly [Codec<void>, string])[] = [
  [keyword("OF"), "OF type"],
  [phrase("PARTITION OF"), "PARTITION OF"],
];

/** Elements outside the subset. */
const rejectedElements: readonly (readonly [Codec<void>, string])[] = [[keyword("LIKE"), "LIKE"]];

/** Table options before the storage clauses, outside the subset. */
const rejectedInheritance: readonly (readonly [Codec<void>, string])[] = [
  [phrase("PARTITION BY"), "PARTITION BY"],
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

/** `INHERITS ( [schema.]name [, …] )`, in PostgreSQL's clause order right after the elements. */
const readInherits = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    if ((yield* take(state, words.inherits)) === undefined) {
      return undefined;
    }
    yield* need(state, openParen);
    const parents = [yield* decodeQualifiedName(names, state)];
    while ((yield* take(state, comma)) !== undefined) {
      parents.push(yield* decodeQualifiedName(names, state));
    }
    yield* need(state, closeParen);
    return parents;
  });

/** The clauses after the element list: `INHERITS`, `USING`, `WITH`, `ON COMMIT`, `TABLESPACE`. */
const readTrailing = (names: PostgresNames, storage: StorageClauseCodecs, state: Reader) =>
  Effect.gen(function* () {
    const inherits = yield* readInherits(names, state);
    yield* rejectForms(state, rejectedInheritance);
    const clauses = yield* storage.read(state);
    const onCommit = yield* storage.readOnCommit(state);
    const tablespace = yield* storage.readTablespace(state);
    return { ...clauses, inherits, onCommit, tablespace };
  });

/**
 * `CREATE [UNLOGGED] TABLE [IF NOT EXISTS] [schema.]name ( element [, …] ) [USING method]
 * [WITH (parameter [= value], …) | WITHOUT OIDS] [ON COMMIT …] [TABLESPACE name]`, where an element is a table
 * constraint or a column definition and the list may be empty. The forms of ADR 0003
 * Decision 3's Out list are rejected with committed errors.
 */
export const createTableRule = (rules: CreateTableRules): Codec<CreateTable> => {
  const { names } = rules;
  const element = tableElementRule(rules);
  const storage = storageClauseCodecs(names);
  return located(
    "CreateTable",
    make<CreateTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TABLE"));
          }
          const unlogged = (yield* take(state, words.unlogged)) !== undefined;
          if ((yield* take(state, words.table)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TABLE"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const { elements, name, schema } = yield* readDefinition(names, element, state);
          const { inherits, onCommit, parameters, tablespace, using, withoutOids } =
            yield* readTrailing(names, storage, state);
          return finish(state, {
            _tag: "CreateTable" as const,
            elements,
            ifNotExists,
            ...(inherits === undefined ? {} : { inherits }),
            name,
            ...(onCommit === undefined ? {} : { onCommit }),
            ...(parameters === undefined ? {} : { parameters }),
            ...(schema === undefined ? {} : { schema }),
            ...(tablespace === undefined ? {} : { tablespace }),
            ...(unlogged ? { unlogged: true as const } : {}),
            ...(using === undefined ? {} : { using }),
            ...(withoutOids === true ? { withoutOids: true as const } : {}),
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
          const parents: string[] = [];
          if (value.inherits !== undefined) {
            if (!Array.isArray(value.inherits) || value.inherits.length === 0) {
              return yield* encodeError("INHERITS needs at least one parent");
            }
            for (const parent of value.inherits) {
              parents.push(yield* encodeQualifiedName(names, parent));
            }
          }
          const clauses = [
            ...(value.inherits === undefined ? [] : [`INHERITS (${parents.join(", ")})`]),
            ...(yield* storage.encode(value)),
            ...(value.onCommit === undefined ? [] : [`ON COMMIT ${value.onCommit}`]),
            ...(value.tablespace === undefined
              ? []
              : [yield* storage.encodeTablespace(value.tablespace)]),
          ];
          return `CREATE ${value.unlogged === true ? "UNLOGGED " : ""}TABLE ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${target} ${body}${clauses.map((clause) => ` ${clause}`).join("")}`;
        }),
    }),
  );
};

/**
 * `CREATE [GLOBAL | LOCAL] TEMPORARY | TEMP TABLE [schema.]name ( element [, …] ) [USING method]
 * [WITH (…) | WITHOUT OIDS] [ON COMMIT …] [TABLESPACE name]` (ADR 0036 Decision 4, ADR 0056
 * Decision 2.7). `createTable` writes the definition.
 */
export const temporaryTableRule = (
  rules: CreateTableRules,
  createTable: Codec<CreateTable>,
): Codec<CreateTemporaryTable> => {
  const { names } = rules;
  const element = tableElementRule(rules);
  const storage = storageClauseCodecs(names);
  return located(
    "CreateTemporaryTable",
    make<CreateTemporaryTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE TEMPORARY TABLE"));
          }
          if ((yield* take(state, words.global)) === undefined) {
            yield* take(state, words.local);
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
          const { inherits, onCommit, parameters, tablespace, using, withoutOids } =
            yield* readTrailing(names, storage, state);
          return finish(state, {
            _tag: "CreateTemporaryTable" as const,
            ...(temp ? { keyword: "TEMP" as const } : {}),
            ...(onCommit === undefined ? {} : { onCommit }),
            table: {
              _tag: "CreateTable" as const,
              elements,
              ifNotExists: false,
              ...(inherits === undefined ? {} : { inherits }),
              name,
              ...(parameters === undefined ? {} : { parameters }),
              ...(schema === undefined ? {} : { schema }),
              ...(tablespace === undefined ? {} : { tablespace }),
              ...(using === undefined ? {} : { using }),
              ...(withoutOids === true ? { withoutOids: true as const } : {}),
            },
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.table.ifNotExists !== false) {
            return yield* encodeError("CREATE TEMPORARY TABLE IF NOT EXISTS is not supported yet");
          }
          const definition = yield* createTable.encode(
            value.onCommit === undefined
              ? value.table
              : { ...value.table, onCommit: value.onCommit },
          );
          return `CREATE ${value.keyword ?? "TEMPORARY"}${definition.slice("CREATE".length)}`;
        }),
    }),
  );
};
