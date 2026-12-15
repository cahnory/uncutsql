// `XMLTABLE(…)` of FROM (ADR 0057 Decision 9.1, `gram.y`'s `xmltable`): the namespaces, the row
// path, the `PASSING` document and the `COLUMNS` of both kinds, each a typed node that encodes back
// canonically. The alias, `LATERAL` and the join around it are `from.ts`'s.
import { Effect } from "effect";

import { encodeError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import type { Expression } from "../expression/types.ts";
import { passingValue } from "../expression/xml-members.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { TypeName } from "../type-name.ts";
import type { XmlNamespace, XmlTable, XmlTableColumn, XmlTableOption } from "./types.ts";

/** What the table is read with: the expressions of its path, document and options. */
export interface XmlTableRules {
  /** The restricted expression (`b_expr`) of namespaces and options. */
  readonly bExpression: Codec<Expression>;
  readonly names: PostgresNames;
  /** The expression of the path and the document (`c_expr`). */
  readonly primary: Codec<Expression>;
  readonly typeName: Codec<TypeName>;
}

/** An `XMLTABLE` without the alias and `LATERAL` of its `FROM` item. */
export type XmlTableBody = Omit<XmlTable, "_tag" | "alias" | "columnAliases" | "lateral">;

const words = {
  as: keyword("AS"),
  columns: keyword("COLUMNS"),
  default: keyword("DEFAULT"),
  notNull: phrase("NOT NULL"),
  null: keyword("NULL"),
  ordinality: phrase("FOR ORDINALITY"),
  path: keyword("PATH"),
  xmlnamespaces: keyword("XMLNAMESPACES"),
  xmltable: keyword("XMLTABLE"),
};

/** Whether `XMLTABLE (` starts at the reader. */
export const startsXmlTable = (state: Reader): Effect.Effect<boolean, ParseError> =>
  Effect.gen(function* () {
    const probe = reader(state.cursor);
    return (yield* take(probe, words.xmltable)) !== undefined && (yield* peek(probe, openParen));
  });

export const xmlTableRule = (rules: XmlTableRules) => {
  const { bExpression, names, primary, typeName } = rules;

  const decodeNamespace = (state: Reader): Effect.Effect<XmlNamespace, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.default)) !== undefined) {
        return { uri: yield* need(state, bExpression) };
      }
      const uri = yield* need(state, bExpression);
      yield* need(state, words.as);
      return { name: yield* need(state, names.columnLabel), uri };
    });

  const decodeOption = (state: Reader): Effect.Effect<XmlTableOption | undefined, ParseError> =>
    Effect.gen(function* () {
      if ((yield* take(state, words.path)) !== undefined) {
        return { kind: "PATH", value: yield* need(state, bExpression) };
      }
      if ((yield* take(state, words.default)) !== undefined) {
        return { kind: "DEFAULT", value: yield* need(state, bExpression) };
      }
      if ((yield* take(state, words.notNull)) !== undefined) {
        return { kind: "NOT NULL" };
      }
      if ((yield* take(state, words.null)) !== undefined) {
        return { kind: "NULL" };
      }
      const name = yield* take(state, names.columnId);
      return name === undefined
        ? undefined
        : { kind: "OPTION", name: name.value, value: yield* need(state, bExpression) };
    });

  const decodeColumn = (state: Reader): Effect.Effect<XmlTableColumn, ParseError> =>
    Effect.gen(function* () {
      const name = yield* need(state, names.columnId);
      if ((yield* take(state, words.ordinality)) !== undefined) {
        return { _tag: "XmlTableOrdinalityColumn", name };
      }
      const type = yield* need(state, typeName);
      const options: XmlTableOption[] = [];
      while (true) {
        const option = yield* decodeOption(state);
        if (option === undefined) {
          break;
        }
        options.push(option);
      }
      return {
        _tag: "XmlTableValueColumn",
        name,
        ...(options.length === 0 ? {} : { options }),
        type,
      };
    });

  /** `XMLTABLE ( … )`, from the word. */
  const decode = (state: Reader): Effect.Effect<XmlTableBody, ParseError> =>
    Effect.gen(function* () {
      yield* need(state, words.xmltable);
      yield* need(state, openParen);
      let namespaces: XmlNamespace[] | undefined;
      if ((yield* take(state, words.xmlnamespaces)) !== undefined) {
        yield* need(state, openParen);
        namespaces = [];
        do {
          namespaces.push(yield* decodeNamespace(state));
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
        yield* need(state, comma);
      }
      const path = yield* need(state, primary);
      const found = yield* passingValue(primary, state.cursor);
      state.cursor = found.next;
      state.nodes.push(...found.nodes);
      yield* need(state, words.columns);
      const columns: XmlTableColumn[] = [];
      do {
        columns.push(yield* decodeColumn(state));
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
      return {
        columns,
        ...(namespaces === undefined ? {} : { namespaces }),
        passing: found.value,
        path,
      };
    });

  const encodeNamespace = (namespace: XmlNamespace): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const uri = yield* bExpression.encode(namespace.uri);
      return namespace.name === undefined
        ? `DEFAULT ${uri}`
        : `${uri} AS ${yield* names.columnLabel.encode(namespace.name)}`;
    });

  const encodeOption = (option: XmlTableOption): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (option.kind) {
        case "NOT NULL":
        case "NULL": {
          return option.kind;
        }
        case "DEFAULT":
        case "PATH": {
          return `${option.kind} ${yield* bExpression.encode(option.value)}`;
        }
        case "OPTION": {
          return `${yield* names.columnId.encode(option.name)} ${yield* bExpression.encode(option.value)}`;
        }
        default: {
          return yield* encodeError("Unknown XMLTABLE column option");
        }
      }
    });

  const encodeColumn = (column: XmlTableColumn): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const name = yield* names.columnId.encode(column.name);
      switch (column._tag) {
        case "XmlTableOrdinalityColumn": {
          return `${name} FOR ORDINALITY`;
        }
        case "XmlTableValueColumn": {
          const parts = [name, yield* typeName.encode(column.type)];
          if (column.options !== undefined) {
            for (const option of yield* nonEmpty(column.options, "XMLTABLE column option")) {
              parts.push(yield* encodeOption(option));
            }
          }
          return parts.join(" ");
        }
        default: {
          return yield* encodeError("Unknown XMLTABLE column");
        }
      }
    });

  const encode = (value: XmlTableBody): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const parts: string[] = [];
      if (value.namespaces !== undefined) {
        const spaces: string[] = [];
        for (const namespace of yield* nonEmpty(value.namespaces, "XMLNAMESPACES entry")) {
          spaces.push(yield* encodeNamespace(namespace));
        }
        parts.push(`XMLNAMESPACES(${spaces.join(", ")}),`);
      }
      const columns: string[] = [];
      for (const column of yield* nonEmpty(value.columns, "XMLTABLE column")) {
        columns.push(yield* encodeColumn(column));
      }
      parts.push(
        `${yield* primary.encode(value.path)} PASSING ${yield* primary.encode(value.passing)} COLUMNS ${columns.join(", ")}`,
      );
      return `XMLTABLE(${parts.join(" ")})`;
    });

  return { decode, encode };
};
