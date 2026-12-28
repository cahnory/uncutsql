import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import type { IndexTerm } from "../create-index.ts";
import { rejectAt } from "../expression/members.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import { encodeCreateOptions, takeCreateOptions } from "../options.ts";
import { serialSpelling, serialTypeName } from "../type-name.ts";
import type { SerialTypeName, TypeName } from "../type-name.ts";
import {
  closeParen,
  comma,
  decodeCollationRef,
  decodeColumnSetting,
  decodeQualifiedName,
  encodeCollationRef,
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
import type { CollationRef, Reader } from "./clauses.ts";
import { storageClauseCodecs } from "./storage-clauses.ts";
import type { StorageClauseCodecs } from "./storage-clauses.ts";
import type {
  ColumnConstraint,
  ColumnDefinition,
  ColumnOptions,
  CreateTable,
  CreateTemporaryTable,
  LikeOption,
  LikeOptionKind,
  PartitionBound,
  PartitionBy,
  PartitionKeyElement,
  TableConstraint,
  TableElement,
  TableLike,
} from "./types.ts";

/** The codecs a column definition is built from. */
export interface ColumnDefinitionRules {
  readonly columnConstraint: Codec<ColumnConstraint>;
  /** Whether the column takes `OPTIONS (…)`: the columns of a foreign table do. */
  readonly foreign?: boolean;
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

/** The codecs CREATE TABLE is built from. */
export interface CreateTableRules {
  readonly columnConstraint: Codec<ColumnConstraint>;
  readonly columnDefinition: Codec<ColumnDefinition>;
  readonly indexTerm: Codec<IndexTerm>;
  readonly names: PostgresNames;
  readonly partitionBound: Codec<PartitionBound>;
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
  partitionBy: phrase("PARTITION BY"),
  partitionOf: phrase("PARTITION OF"),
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
  foreign = false,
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
          const options = foreign ? yield* takeCreateOptions(names, state) : undefined;
          const collation =
            (yield* take(state, words.collate)) === undefined
              ? undefined
              : yield* decodeCollationRef(names, state);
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
            ...collation,
            ...(compression === undefined ? {} : { compression }),
            constraints,
            name,
            ...(options === undefined ? {} : { options }),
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
          if (value.options !== undefined) {
            if (!foreign) {
              return yield* encodeError("Column OPTIONS belong to a foreign table");
            }
            parts.push(yield* encodeCreateOptions(names, value.options));
          }
          if (value.collation !== undefined) {
            parts.push(`COLLATE ${yield* encodeCollationRef(names, value as CollationRef)}`);
          }
          for (const constraint of value.constraints) {
            parts.push(yield* columnConstraint.encode(constraint));
          }
          return parts.join(" ");
        }),
    }),
  );

const typedWords = {
  of: keyword("OF"),
  options: keyword("OPTIONS"),
  with: keyword("WITH"),
};

/** `name [WITH OPTIONS] [constraint …]`, a column of a typed table. */
const columnOptionsRule = (
  names: PostgresNames,
  columnConstraint: Codec<ColumnConstraint>,
): Codec<ColumnOptions> =>
  located(
    "ColumnOptions",
    make<ColumnOptions>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const name = (yield* take(state, names.columnId))?.value;
          if (name === undefined) {
            return yield* Effect.fail(parseError(cursor, "column name"));
          }
          let withOptions = false;
          if ((yield* take(state, typedWords.with)) !== undefined) {
            yield* need(state, typedWords.options);
            withOptions = true;
          }
          const constraints: ColumnConstraint[] = [];
          while (true) {
            const constraint = yield* take(state, columnConstraint);
            if (constraint === undefined) {
              break;
            }
            constraints.push(constraint.value);
          }
          return finish(state, {
            _tag: "ColumnOptions" as const,
            constraints,
            name,
            ...(withOptions ? { withOptions: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.constraints)) {
            return yield* encodeError("A column needs a constraint list");
          }
          const parts = [yield* names.columnId.encode(value.name)];
          if (value.withOptions === true) {
            parts.push("WITH OPTIONS");
          }
          for (const constraint of value.constraints) {
            parts.push(yield* columnConstraint.encode(constraint));
          }
          return parts.join(" ");
        }),
    }),
  );

const likeOptionKinds: readonly LikeOptionKind[] = [
  "ALL",
  "COMMENTS",
  "COMPRESSION",
  "CONSTRAINTS",
  "DEFAULTS",
  "GENERATED",
  "IDENTITY",
  "INDEXES",
  "STATISTICS",
  "STORAGE",
];

const likeWords = {
  excluding: keyword("EXCLUDING"),
  including: keyword("INCLUDING"),
  like: keyword("LIKE"),
  options: new Map(likeOptionKinds.map((kind) => [kind, keyword(kind)])),
};

/** `LIKE source [{ INCLUDING | EXCLUDING } option …]`. */
const likeRule = (names: PostgresNames): Codec<TableLike> =>
  located(
    "TableLike",
    make<TableLike>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, likeWords.like)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "LIKE"));
          }
          const source = yield* decodeQualifiedName(names, state);
          const options: LikeOption[] = [];
          while (true) {
            const include =
              (yield* take(state, likeWords.including)) !== undefined
                ? true
                : (yield* take(state, likeWords.excluding)) !== undefined
                  ? false
                  : undefined;
            if (include === undefined) {
              break;
            }
            let found: LikeOptionKind | undefined;
            for (const [kind, word] of likeWords.options) {
              if ((yield* take(state, word)) !== undefined) {
                found = kind;
                break;
              }
            }
            if (found === undefined) {
              return yield* Effect.fail(
                parseError(
                  state.cursor,
                  "COMMENTS, COMPRESSION, CONSTRAINTS, DEFAULTS, GENERATED, IDENTITY, INDEXES, STATISTICS, STORAGE or ALL",
                ).with({ committed: true }),
              );
            }
            options.push({ include, kind: found });
          }
          return finish(state, { _tag: "Like" as const, options, source });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.options)) {
            return yield* encodeError("LIKE needs an option list");
          }
          const parts = ["LIKE", yield* encodeQualifiedName(names, value.source)];
          for (const option of value.options) {
            if (!likeOptionKinds.includes(option.kind)) {
              return yield* encodeError(`LIKE has an unknown option ${String(option.kind)}`);
            }
            parts.push(`${option.include ? "INCLUDING" : "EXCLUDING"} ${option.kind}`);
          }
          return parts.join(" ");
        }),
    }),
  );

const partitionStrategies = [
  ["range", keyword("RANGE")],
  ["list", keyword("LIST")],
  ["hash", keyword("HASH")],
] as const;

/**
 * `PARTITION BY RANGE | LIST | HASH ( element [, …] )`, each element an index term without sort
 * order and operator class parameters, as PostgreSQL's `part_elem` (ADR 0056 Decision 5.1).
 */
const partitionByRule = (term: Codec<IndexTerm>): Codec<PartitionBy> =>
  located(
    "PartitionBy",
    make<PartitionBy>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.partitionBy)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "PARTITION BY"));
          }
          let strategy: PartitionBy["strategy"] | undefined;
          for (const [name, word] of partitionStrategies) {
            if ((yield* take(state, word)) !== undefined) {
              strategy = name;
              break;
            }
          }
          if (strategy === undefined) {
            return yield* rejectAt(state.cursor, "RANGE, LIST or HASH");
          }
          yield* need(state, openParen);
          const key: PartitionKeyElement[] = [];
          do {
            const start = state.cursor;
            const element = yield* need(state, term);
            if (
              element.order !== undefined ||
              element.nulls !== undefined ||
              element.opclassParameters !== undefined
            ) {
              return yield* rejectAt(
                start,
                "a partition key element without ASC, DESC, NULLS or operator class parameters",
              );
            }
            key.push({
              ...(element.collation === undefined ? {} : { collation: element.collation }),
              ...(element.collationSchema === undefined
                ? {}
                : { collationSchema: element.collationSchema }),
              expression: element.expression,
              ...(element.opclass === undefined ? {} : { opclass: element.opclass }),
            });
          } while ((yield* take(state, comma)) !== undefined);
          yield* need(state, closeParen);
          return finish(state, { key, strategy });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            !partitionStrategies.some(([name]) => name === value.strategy) ||
            !Array.isArray(value.key) ||
            value.key.length === 0
          ) {
            return yield* encodeError("PARTITION BY needs RANGE, LIST or HASH and a key element");
          }
          const elements: string[] = [];
          for (const element of value.key) {
            elements.push(yield* term.encode(element));
          }
          return `PARTITION BY ${value.strategy.toUpperCase()} (${elements.join(", ")})`;
        }),
    }),
  );

/** An element of a typed table: a table constraint or `name [WITH OPTIONS] …`. */
export const typedElementRule = ({
  columnConstraint,
  names,
  tableConstraint,
}: CreateTableRules): Codec<TableElement> => {
  const options = columnOptionsRule(names, columnConstraint);
  return make<TableElement>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const constraint = yield* take(state, tableConstraint);
        const value = constraint?.value ?? (yield* need(state, options));
        return finish(state, value);
      }),
    encode: (value) =>
      value._tag === "ColumnOptions"
        ? options.encode(value)
        : tableConstraint.encode(value as TableConstraint),
  });
};

export const tableElementRule = ({
  columnDefinition,
  names,
  tableConstraint,
}: CreateTableRules): Codec<TableElement> => {
  const like = likeRule(names);
  return make<TableElement>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        const copy = yield* take(state, like);
        if (copy !== undefined) {
          return finish(state, copy.value);
        }
        const constraint = yield* take(state, tableConstraint);
        const value = constraint?.value ?? (yield* need(state, columnDefinition));
        return finish(state, value);
      }),
    encode: (value) =>
      value._tag === "Like"
        ? like.encode(value)
        : value._tag === "ColumnDefinition"
          ? columnDefinition.encode(value)
          : value._tag === "ColumnOptions"
            ? encodeError("WITH OPTIONS belongs to a typed table")
            : tableConstraint.encode(value),
  });
};

/**
 * `[schema.]name ( element [, …] )`, after `TABLE [IF NOT EXISTS]`, or `[schema.]name OF type [(
 * element [, …] )]` for a typed table, whose list is never empty.
 */
const readDefinition = (
  names: PostgresNames,
  element: Codec<TableElement>,
  typedElement: Codec<TableElement>,
  partitionBound: Codec<PartitionBound>,
  state: Reader,
) =>
  Effect.gen(function* () {
    const target = yield* decodeQualifiedName(names, state);
    const elements: TableElement[] = [];
    if ((yield* take(state, words.partitionOf)) !== undefined) {
      const parent = yield* decodeQualifiedName(names, state);
      if ((yield* take(state, openParen)) !== undefined) {
        do {
          elements.push(yield* need(state, typedElement));
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
      }
      const bound = yield* need(state, partitionBound);
      return { ...target, elements, ofType: undefined, partitionOf: { bound, parent } };
    }
    if ((yield* take(state, typedWords.of)) !== undefined) {
      const ofType = yield* decodeQualifiedName(names, state);
      if ((yield* take(state, openParen)) !== undefined) {
        do {
          elements.push(yield* need(state, typedElement));
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
      }
      return { ...target, elements, ofType, partitionOf: undefined };
    }
    yield* need(state, openParen);
    if ((yield* take(state, closeParen)) === undefined) {
      do {
        elements.push(yield* need(state, element));
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
    }
    return { ...target, elements, ofType: undefined, partitionOf: undefined };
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

/**
 * The clauses after the element list: `INHERITS`, `PARTITION BY`, `USING`, `WITH`, `ON COMMIT`,
 * `TABLESPACE`.
 */
const readTrailing = (
  names: PostgresNames,
  partition: Codec<PartitionBy>,
  storage: StorageClauseCodecs,
  state: Reader,
  typed: boolean,
) =>
  Effect.gen(function* () {
    // A typed table and a partition have no INHERITS clause: PostgreSQL's grammar does not take one.
    const inherits = typed ? undefined : yield* readInherits(names, state);
    const partitionBy = (yield* take(state, partition))?.value;
    const clauses = yield* storage.read(state);
    const onCommit = yield* storage.readOnCommit(state);
    const tablespace = yield* storage.readTablespace(state);
    return { ...clauses, inherits, onCommit, partitionBy, tablespace };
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
  const typedElement = typedElementRule(rules);
  const storage = storageClauseCodecs(names);
  const partition = partitionByRule(rules.indexTerm);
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
          const { elements, name, ofType, partitionOf, schema } = yield* readDefinition(
            names,
            element,
            typedElement,
            rules.partitionBound,
            state,
          );
          const { inherits, onCommit, parameters, partitionBy, tablespace, using, withoutOids } =
            yield* readTrailing(
              names,
              partition,
              storage,
              state,
              ofType !== undefined || partitionOf !== undefined,
            );
          return finish(state, {
            _tag: "CreateTable" as const,
            elements,
            ifNotExists,
            ...(inherits === undefined ? {} : { inherits }),
            name,
            ...(ofType === undefined ? {} : { ofType }),
            ...(onCommit === undefined ? {} : { onCommit }),
            ...(parameters === undefined ? {} : { parameters }),
            ...(partitionBy === undefined ? {} : { partitionBy }),
            ...(partitionOf === undefined ? {} : { partitionOf }),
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
          const typed = value.ofType !== undefined || value.partitionOf !== undefined;
          if (value.ofType !== undefined && value.partitionOf !== undefined) {
            return yield* encodeError("A table is typed or a partition, not both");
          }
          if (typed && value.inherits !== undefined) {
            return yield* encodeError("A typed table and a partition take no INHERITS");
          }
          const elements: string[] = [];
          for (const item of value.elements) {
            elements.push(`  ${yield* (typed ? typedElement : element).encode(item)}`);
          }
          const list = elements.length === 0 ? "()" : `(\n${elements.join(",\n")}\n)`;
          const body =
            value.partitionOf !== undefined
              ? `PARTITION OF ${yield* encodeQualifiedName(names, value.partitionOf.parent)}${elements.length === 0 ? "" : ` ${list}`} ${yield* rules.partitionBound.encode(value.partitionOf.bound)}`
              : value.ofType !== undefined
                ? `OF ${yield* encodeQualifiedName(names, value.ofType)}${elements.length === 0 ? "" : ` ${list}`}`
                : list;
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
            ...(value.partitionBy === undefined
              ? []
              : [yield* partition.encode(value.partitionBy)]),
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
  const typedElement = typedElementRule(rules);
  const storage = storageClauseCodecs(names);
  const partition = partitionByRule(rules.indexTerm);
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
          const { elements, name, ofType, partitionOf, schema } = yield* readDefinition(
            names,
            element,
            typedElement,
            rules.partitionBound,
            state,
          );
          const { inherits, onCommit, parameters, partitionBy, tablespace, using, withoutOids } =
            yield* readTrailing(
              names,
              partition,
              storage,
              state,
              ofType !== undefined || partitionOf !== undefined,
            );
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
              ...(ofType === undefined ? {} : { ofType }),
              ...(parameters === undefined ? {} : { parameters }),
              ...(partitionBy === undefined ? {} : { partitionBy }),
              ...(partitionOf === undefined ? {} : { partitionOf }),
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
