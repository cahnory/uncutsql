import { Effect } from "effect";

import { encodeError, located, make } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import {
  encodeTableName,
  finish,
  need,
  nonEmpty,
  peek,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import type { MysqlNames } from "./lexical.ts";
import type { MysqlSyntax } from "./syntax.ts";
import type { TypeName } from "./type-name.ts";
import { notSupportedYet, refuseUnread } from "./unsupported.ts";
import type { Unread } from "./unsupported.ts";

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

/** `DECLARE EXTERNAL TABLE [database.]name ( [element, …] )` (ADR 0065 Decision 10.4, Option A). */
export interface DeclareExternalTable {
  readonly _tag: "DeclareExternalTable";
  readonly database?: string;
  readonly elements: readonly ExternalTableElement[];
  readonly name: string;
}

/** The codecs an external table declaration is built from. */
export interface DeclareExternalRules {
  readonly names: MysqlNames;
  readonly syntax: MysqlSyntax;
  readonly typeName: Codec<TypeName>;
}

/** Builds the minimal carried-ADR declaration; native key forms are refused by name. */
export const declareExternalTableRule = ({
  names,
  syntax,
  typeName,
}: DeclareExternalRules): Codec<DeclareExternalTable> => {
  const rejectAt = (state: Reader, what: string): Effect.Effect<never, ParseError> =>
    Effect.flatMap(syntax.tokenStart(state.cursor), (at) =>
      Effect.fail(notSupportedYet(at, `${what} in an external declaration`)),
    );
  const refuse = (state: Reader, forms: readonly Unread[]): Effect.Effect<void, ParseError> =>
    refuseUnread(
      syntax,
      state,
      forms.map(([codec, what]) => [codec, `${what} in an external declaration`] as const),
    );

  const columnClauses: readonly Unread[] = [
    [syntax.keyword("DEFAULT"), "DEFAULT"],
    [syntax.keyword("CHECK"), "CHECK"],
    [syntax.keyword("REFERENCES"), "REFERENCES"],
    [syntax.keyword("GENERATED"), "GENERATED"],
    [syntax.keyword("AUTO_INCREMENT"), "AUTO_INCREMENT"],
    [syntax.keyword("ON"), "ON UPDATE"],
    [syntax.keyword("COLLATE"), "COLLATE"],
    [syntax.keyword("CHARACTER"), "CHARACTER SET"],
    [syntax.keyword("NULL"), "NULL"],
    [syntax.keyword("CONSTRAINT"), "CONSTRAINT"],
    [syntax.keyword("COMMENT"), "COMMENT"],
    [syntax.keyword("COLUMN_FORMAT"), "COLUMN_FORMAT"],
    [syntax.keyword("STORAGE"), "STORAGE"],
    [syntax.keyword("SRID"), "SRID"],
    [syntax.keyword("INVISIBLE"), "INVISIBLE"],
    [syntax.keyword("VISIBLE"), "VISIBLE"],
    [syntax.keyword("ENGINE_ATTRIBUTE"), "ENGINE_ATTRIBUTE"],
    [syntax.keyword("SECONDARY_ENGINE_ATTRIBUTE"), "SECONDARY_ENGINE_ATTRIBUTE"],
    [syntax.keyword("DEFERRABLE"), "DEFERRABLE"],
    [syntax.keyword("INITIALLY"), "DEFERRABLE"],
    [syntax.keyword("INCLUDE"), "INCLUDE"],
    [syntax.keyword("ENFORCED"), "ENFORCED"],
    [syntax.phrase("NOT ENFORCED"), "NOT ENFORCED"],
    [syntax.phrase("NULLS NOT DISTINCT"), "NULLS NOT DISTINCT"],
    [syntax.phrase("NULLS DISTINCT"), "NULLS DISTINCT"],
  ];
  const afterColumnKey: readonly Unread[] = [
    [syntax.phrase("NOT NULL"), "NOT NULL after a column key"],
    [syntax.phrase("PRIMARY KEY"), "a second column key"],
    [syntax.keyword("UNIQUE"), "a second column key"],
    [syntax.keyword("KEY"), "KEY"],
    [syntax.keyword("USING"), "USING"],
    [syntax.keyword("ASC"), "ASC"],
    [syntax.keyword("DESC"), "DESC"],
    ...columnClauses,
  ];
  const elementStarts: readonly Unread[] = [
    [syntax.keyword("CONSTRAINT"), "CONSTRAINT"],
    [syntax.keyword("FOREIGN"), "FOREIGN KEY"],
    [syntax.keyword("CHECK"), "CHECK"],
    [syntax.keyword("EXCLUDE"), "EXCLUDE"],
    [syntax.keyword("LIKE"), "LIKE"],
    [syntax.keyword("PERIOD"), "PERIOD"],
  ];
  const keyClauses: readonly Unread[] = [
    [syntax.keyword("KEY"), "KEY"],
    [syntax.keyword("USING"), "USING"],
    [syntax.keyword("ASC"), "ASC"],
    [syntax.keyword("DESC"), "DESC"],
    [syntax.keyword("INVISIBLE"), "INVISIBLE"],
    [syntax.keyword("VISIBLE"), "VISIBLE"],
    [syntax.keyword("INCLUDE"), "INCLUDE"],
    [syntax.keyword("DEFERRABLE"), "DEFERRABLE"],
    [syntax.keyword("INITIALLY"), "DEFERRABLE"],
    [syntax.keyword("ENFORCED"), "ENFORCED"],
    [syntax.phrase("NOT ENFORCED"), "NOT ENFORCED"],
    [syntax.phrase("NULLS NOT DISTINCT"), "NULLS NOT DISTINCT"],
    [syntax.phrase("NULLS DISTINCT"), "NULLS DISTINCT"],
  ];
  const tableOptions: readonly Unread[] = [
    [syntax.keyword("ENGINE"), "ENGINE"],
    [syntax.phrase("PARTITION BY"), "PARTITION BY"],
    [syntax.keyword("USING"), "USING"],
    [syntax.keyword("WITH"), "WITH"],
    [syntax.keyword("COMMENT"), "COMMENT"],
    [syntax.phrase("CHARACTER SET"), "CHARACTER SET"],
    [syntax.keyword("COLLATE"), "COLLATE"],
    [syntax.keyword("DEFAULT"), "DEFAULT"],
    [syntax.keyword("AUTO_INCREMENT"), "AUTO_INCREMENT"],
    [syntax.keyword("TABLESPACE"), "TABLESPACE"],
    [syntax.keyword("UNION"), "UNION"],
    [syntax.keyword("INSERT_METHOD"), "INSERT_METHOD"],
    [syntax.keyword("DATA"), "DATA DIRECTORY"],
    [syntax.keyword("INDEX"), "INDEX DIRECTORY"],
    [syntax.keyword("CONNECTION"), "CONNECTION"],
    [syntax.keyword("CHECKSUM"), "CHECKSUM"],
    [syntax.keyword("DELAY_KEY_WRITE"), "DELAY_KEY_WRITE"],
    [syntax.keyword("ENCRYPTION"), "ENCRYPTION"],
    [syntax.keyword("ROW_FORMAT"), "ROW_FORMAT"],
    [syntax.keyword("STATS_AUTO_RECALC"), "STATS_AUTO_RECALC"],
    [syntax.keyword("STATS_PERSISTENT"), "STATS_PERSISTENT"],
    [syntax.keyword("STATS_SAMPLE_PAGES"), "STATS_SAMPLE_PAGES"],
    [syntax.keyword("SECONDARY_ENGINE"), "SECONDARY_ENGINE"],
    [syntax.keyword("SECONDARY_ENGINE_ATTRIBUTE"), "SECONDARY_ENGINE_ATTRIBUTE"],
    [syntax.keyword("ENGINE_ATTRIBUTE"), "ENGINE_ATTRIBUTE"],
  ];

  /** A nonempty list of bare column names, in written order; no prefix, order or expression. */
  const columns: Codec<readonly string[]> = make<readonly string[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        yield* need(state, syntax.openParen);
        if (yield* peek(state, syntax.closeParen)) {
          return yield* rejectAt(state, "an empty key column list");
        }
        const values: string[] = [];
        do {
          if (yield* peek(state, syntax.openParen)) {
            return yield* rejectAt(state, "a functional key part");
          }
          values.push(yield* need(state, names.identifier));
          if (yield* peek(state, syntax.openParen)) {
            return yield* rejectAt(state, "a prefix length");
          }
          yield* refuse(state, keyClauses);
        } while ((yield* take(state, syntax.comma)) !== undefined);
        yield* need(state, syntax.closeParen);
        return finish(state, values);
      }),
    encode: (values) =>
      Effect.gen(function* () {
        const parts: string[] = [];
        for (const value of yield* nonEmpty(values, "key column")) {
          parts.push(yield* names.identifier.encode(value));
        }
        return `(${parts.join(", ")})`;
      }),
  });

  const decodeColumn = (state: Reader): Effect.Effect<ExternalColumn, ParseError> =>
    Effect.gen(function* () {
      const name = yield* need(state, names.identifier);
      const type = yield* need(state, typeName);
      yield* refuse(state, columnClauses);
      const notNull = (yield* take(state, syntax.phrase("NOT NULL"))) !== undefined;
      yield* refuse(state, columnClauses);
      const key =
        (yield* take(state, syntax.phrase("PRIMARY KEY"))) !== undefined
          ? ("PRIMARY KEY" as const)
          : (yield* take(state, syntax.keyword("UNIQUE"))) !== undefined
            ? ("UNIQUE" as const)
            : undefined;
      yield* refuse(state, key === undefined ? columnClauses : afterColumnKey);
      if (key !== undefined && (yield* peek(state, names.identifier))) {
        return yield* rejectAt(state, "a key name");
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
          yield* refuse(state, elementStarts);
          const tag =
            (yield* take(state, syntax.phrase("PRIMARY KEY"))) !== undefined
              ? ("PrimaryKey" as const)
              : (yield* take(state, syntax.keyword("UNIQUE"))) !== undefined
                ? ("Unique" as const)
                : undefined;
          if (tag === undefined) {
            return finish(state, yield* decodeColumn(state));
          }
          yield* refuse(state, keyClauses);
          if (!(yield* peek(state, syntax.openParen)) && (yield* peek(state, names.identifier))) {
            return yield* rejectAt(state, "a key name");
          }
          const list = yield* need(state, columns);
          yield* refuse(state, keyClauses);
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
            yield* names.identifier.encode(value.name),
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
          yield* need(state, syntax.phrase("DECLARE EXTERNAL TABLE"));
          yield* refuse(state, [
            [syntax.phrase("IF NOT EXISTS"), "IF NOT EXISTS"],
            [syntax.phrase("PARTITION OF"), "PARTITION OF"],
          ]);
          const target = yield* syntax.decodeTableName(names, state);
          yield* refuse(state, [
            [syntax.keyword("AS"), "AS query"],
            [syntax.keyword("LIKE"), "LIKE"],
          ]);
          yield* need(state, syntax.openParen);
          const elements: ExternalTableElement[] = [];
          if ((yield* take(state, syntax.closeParen)) === undefined) {
            do {
              elements.push(yield* need(state, element));
            } while ((yield* take(state, syntax.comma)) !== undefined);
            yield* need(state, syntax.closeParen);
          }
          yield* refuse(state, tableOptions);
          return finish(state, {
            _tag: "DeclareExternalTable" as const,
            ...(target.database === undefined ? {} : { database: target.database }),
            elements,
            name: target.name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.elements)) {
            return yield* encodeError("DECLARE EXTERNAL TABLE needs an element list");
          }
          const target = yield* encodeTableName(names, value);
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
