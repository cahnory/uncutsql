import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { attempt, encodeError, rejectAt } from "../expression/members.ts";
import { keyword } from "../lexical.ts";
import { integer } from "../type-name.ts";
import {
  anyOf,
  closeParen,
  comma,
  decodeTableName,
  encodeTableName,
  finish,
  member,
  memberUnion,
  nameList,
  need,
  nonEmpty,
  openParen,
  outOfScope,
  peek,
  phrase,
  reader,
  rejectForms,
  take,
  unsupported,
} from "./clauses.ts";
import type { Reader, RejectedForm } from "./clauses.ts";
import { decodeParenthesized, rejectedEnforcement } from "./column-attributes.ts";
import type { ElementLexical } from "./column-attributes.ts";
import type {
  CheckElement,
  ColumnDefinition,
  ForeignKeyElement,
  IndexElement,
  KeyOrder,
  KeyPart,
  PrimaryKeyElement,
  ReferentialAction,
  TableConstraint,
  TableElement,
  UniqueElement,
} from "./types.ts";

/** The MySQL table constraint and index forms, each under the `_tag` it reads and writes. */
export interface MysqlTableElementMembers {
  readonly Check: Codec<CheckElement>;
  readonly ForeignKey: Codec<ForeignKeyElement>;
  readonly Index: Codec<IndexElement>;
  readonly PrimaryKey: Codec<PrimaryKeyElement>;
  readonly Unique: Codec<UniqueElement>;
}

const words = {
  asc: keyword("ASC"),
  check: keyword("CHECK"),
  constraint: keyword("CONSTRAINT"),
  desc: keyword("DESC"),
  foreignKey: phrase("FOREIGN KEY"),
  index: anyOf(keyword("INDEX"), keyword("KEY")),
  match: keyword("MATCH"),
  onDelete: phrase("ON DELETE"),
  onUpdate: phrase("ON UPDATE"),
  primaryKey: phrase("PRIMARY KEY"),
  references: keyword("REFERENCES"),
  unique: keyword("UNIQUE"),
};

/** `USING BTREE | HASH` before the key parts. */
export const rejectedIndexType: readonly RejectedForm[] = [
  outOfScope(keyword("USING"), "USING BTREE | HASH"),
];

/** Index options after the key parts. */
export const rejectedIndexOptions: readonly RejectedForm[] = [
  ...rejectedIndexType,
  outOfScope(keyword("KEY_BLOCK_SIZE"), "KEY_BLOCK_SIZE"),
  outOfScope(phrase("WITH PARSER"), "WITH PARSER"),
  outOfScope(keyword("COMMENT"), "COMMENT"),
  outOfScope(keyword("VISIBLE"), "VISIBLE"),
  outOfScope(keyword("INVISIBLE"), "INVISIBLE"),
  outOfScope(keyword("ENGINE_ATTRIBUTE"), "ENGINE_ATTRIBUTE"),
  outOfScope(keyword("SECONDARY_ENGINE_ATTRIBUTE"), "SECONDARY_ENGINE_ATTRIBUTE"),
];

/** Elements outside the subset. */
const rejectedElements: readonly RejectedForm[] = [
  outOfScope(keyword("FULLTEXT"), "FULLTEXT"),
  outOfScope(keyword("SPATIAL"), "SPATIAL"),
  outOfScope(keyword("LIKE"), "LIKE"),
];

const actions: readonly (readonly [Codec<void>, ReferentialAction])[] = [
  [keyword("RESTRICT"), "RESTRICT"],
  [keyword("CASCADE"), "CASCADE"],
  [phrase("SET NULL"), "SET NULL"],
  [phrase("NO ACTION"), "NO ACTION"],
];
const referentialActions: ReadonlySet<string> = new Set(actions.map(([, action]) => action));

const rejectedActions: readonly RejectedForm[] = [
  outOfScope(phrase("SET DEFAULT"), "SET DEFAULT (InnoDB rejects it)"),
];

const rejectedMatch: readonly RejectedForm[] = [
  outOfScope(words.match, "MATCH (InnoDB ignores it)"),
];

const decodeAction = (state: Reader): Effect.Effect<ReferentialAction, ParseError> =>
  Effect.gen(function* () {
    yield* rejectForms(state, rejectedActions);
    for (const [codec, action] of actions) {
      if ((yield* take(state, codec)) !== undefined) {
        return action;
      }
    }
    return yield* rejectAt(state.cursor, "RESTRICT, CASCADE, SET NULL or NO ACTION");
  });

const encodeAction = (action: ReferentialAction | undefined, clause: string) =>
  action === undefined
    ? Effect.succeed("")
    : referentialActions.has(action)
      ? Effect.succeed(` ${clause} ${action}`)
      : encodeError(`Unknown referential action ${String(action)}`);

/** `column [(length)] [ASC | DESC]` or `(expr) [ASC | DESC]`. */
const keyPart = ({ expression, names }: ElementLexical): Codec<KeyPart> =>
  make<KeyPart>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        let part: KeyPart;
        if ((yield* take(state, openParen)) !== undefined) {
          const value = yield* need(state, expression);
          yield* need(state, closeParen);
          part = { expression: value };
        } else {
          const column = (yield* take(state, names.identifier))?.value;
          if (column === undefined) {
            return yield* Effect.fail(parseError(cursor, "key part"));
          }
          if ((yield* take(state, openParen)) === undefined) {
            part = { column };
          } else {
            const length = yield* need(state, integer);
            yield* need(state, closeParen);
            part = { column, length };
          }
        }
        const order: KeyOrder | undefined =
          (yield* take(state, words.asc)) !== undefined
            ? "ASC"
            : (yield* take(state, words.desc)) !== undefined
              ? "DESC"
              : undefined;
        return finish(state, order === undefined ? part : { ...part, order });
      }),
    encode: (part) =>
      Effect.gen(function* () {
        if (typeof part !== "object" || part === null) {
          return yield* encodeError("A key part is an object");
        }
        let text: string;
        if ("expression" in part) {
          text = `(${yield* expression.encode(part.expression)})`;
        } else {
          text = yield* names.identifier.encode(part.column);
          if (part.length !== undefined) {
            text += `(${yield* integer.encode(part.length)})`;
          }
        }
        if (part.order === undefined) {
          return text;
        }
        return part.order === "ASC" || part.order === "DESC"
          ? `${text} ${part.order}`
          : yield* encodeError(`Unknown key order ${String(part.order)}`);
      }),
  });

/** `( key_part [, …] )`, at least one. */
export const keyPartList = (lexical: ElementLexical): Codec<readonly KeyPart[]> => {
  const part = keyPart(lexical);
  return make<readonly KeyPart[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader((yield* openParen.decode(cursor)).next);
        const parts: KeyPart[] = [];
        do {
          parts.push(yield* need(state, part));
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
        return finish(state, parts);
      }),
    encode: (parts) =>
      Effect.gen(function* () {
        const texts: string[] = [];
        for (const item of yield* nonEmpty(parts, "key part")) {
          texts.push(yield* part.encode(item));
        }
        return `(${texts.join(", ")})`;
      }),
  });
};

/**
 * Builds the MySQL table constraint and index forms: CHECK and functional key parts read the
 * full expression. Forms are tried in record order.
 */
export const mysqlTableElementMembers = (lexical: ElementLexical): MysqlTableElementMembers => {
  const { expression, names } = lexical;
  const keyParts = keyPartList(lexical);
  const columns = nameList(names);
  const optionalName = (value: string | undefined) =>
    value === undefined
      ? Effect.succeed("")
      : Effect.map(names.identifier.encode(value), (text) => ` ${text}`);
  /** `[USING …] (key_part, …) [index options]`, after the name. */
  const decodeKeys = (state: Reader) =>
    Effect.gen(function* () {
      yield* rejectForms(state, rejectedIndexType);
      const parts = yield* need(state, keyParts);
      yield* rejectForms(state, rejectedIndexOptions);
      return parts;
    });
  return {
    Check: member(
      "CHECK",
      words.check,
      (state) =>
        Effect.gen(function* () {
          const value = yield* decodeParenthesized(expression, state);
          yield* rejectForms(state, rejectedEnforcement);
          return { _tag: "Check" as const, expression: value };
        }),
      (value: CheckElement) =>
        Effect.map(expression.encode(value.expression), (text) => `CHECK (${text})`),
    ),
    ForeignKey: member(
      "FOREIGN KEY",
      words.foreignKey,
      (state) =>
        Effect.gen(function* () {
          const name = (yield* take(state, names.identifier))?.value;
          const keys = yield* need(state, columns);
          yield* need(state, words.references);
          const target = yield* decodeTableName(names, state);
          const referenced = yield* need(state, columns);
          let onDelete: ReferentialAction | undefined;
          let onUpdate: ReferentialAction | undefined;
          while (true) {
            yield* rejectForms(state, rejectedMatch);
            const start = state.cursor;
            if ((yield* take(state, words.onDelete)) !== undefined) {
              if (onDelete !== undefined) {
                return yield* rejectAt(start, "a single ON DELETE clause");
              }
              onDelete = yield* decodeAction(state);
            } else if ((yield* take(state, words.onUpdate)) !== undefined) {
              if (onUpdate !== undefined) {
                return yield* rejectAt(start, "a single ON UPDATE clause");
              }
              onUpdate = yield* decodeAction(state);
            } else {
              break;
            }
          }
          return {
            _tag: "ForeignKey" as const,
            columns: keys,
            ...(name === undefined ? {} : { name }),
            ...(onDelete === undefined ? {} : { onDelete }),
            ...(onUpdate === undefined ? {} : { onUpdate }),
            referencedColumns: referenced,
            ...(target.database === undefined ? {} : { referencedDatabase: target.database }),
            referencedTable: target.name,
          };
        }),
      (value: ForeignKeyElement) =>
        Effect.gen(function* () {
          const name = yield* optionalName(value.name);
          const keys = yield* columns.encode(value.columns);
          const target = yield* encodeTableName(
            names,
            value.referencedDatabase === undefined
              ? { name: value.referencedTable }
              : { database: value.referencedDatabase, name: value.referencedTable },
          );
          const referenced = yield* columns.encode(value.referencedColumns);
          const onDelete = yield* encodeAction(value.onDelete, "ON DELETE");
          const onUpdate = yield* encodeAction(value.onUpdate, "ON UPDATE");
          return `FOREIGN KEY${name} ${keys} REFERENCES ${target} ${referenced}${onDelete}${onUpdate}`;
        }),
    ),
    Index: member(
      "INDEX",
      words.index,
      (state) =>
        Effect.gen(function* () {
          yield* rejectForms(state, rejectedIndexType);
          if (yield* peek(state, openParen)) {
            return yield* rejectAt(state.cursor, unsupported("an unnamed INDEX"));
          }
          const name = yield* need(state, names.identifier);
          return { _tag: "Index" as const, keyParts: yield* decodeKeys(state), name };
        }),
      (value: IndexElement) =>
        Effect.gen(function* () {
          const name = yield* names.identifier.encode(value.name);
          return `INDEX ${name} ${yield* keyParts.encode(value.keyParts)}`;
        }),
    ),
    PrimaryKey: member(
      "PRIMARY KEY",
      words.primaryKey,
      (state) =>
        Effect.gen(function* () {
          yield* rejectForms(state, rejectedIndexType);
          if (yield* peek(state, names.identifier)) {
            return yield* rejectAt(state.cursor, unsupported("an index name after PRIMARY KEY"));
          }
          return { _tag: "PrimaryKey" as const, keyParts: yield* decodeKeys(state) };
        }),
      (value: PrimaryKeyElement) =>
        Effect.map(keyParts.encode(value.keyParts), (text) => `PRIMARY KEY ${text}`),
    ),
    Unique: member(
      "UNIQUE",
      words.unique,
      (state) =>
        Effect.gen(function* () {
          yield* take(state, words.index);
          yield* rejectForms(state, rejectedIndexType);
          const name = (yield* take(state, names.identifier))?.value;
          const parts = yield* decodeKeys(state);
          return {
            _tag: "Unique" as const,
            keyParts: parts,
            ...(name === undefined ? {} : { name }),
          };
        }),
      (value: UniqueElement) =>
        Effect.gen(function* () {
          const name = yield* optionalName(value.name);
          return `UNIQUE KEY${name} ${yield* keyParts.encode(value.keyParts)}`;
        }),
    ),
  };
};

/** The members that `CONSTRAINT [symbol]` may precede: all but INDEX. */
const unnamed: ReadonlySet<string> = new Set(["Index"]);

/**
 * Builds the table element codec: a table constraint or index from the member record, tried in
 * record order and written by `_tag`, with an optional `CONSTRAINT [symbol]` before every member
 * but INDEX, or else a column definition.
 */
export const tableElementRule = (
  members: MysqlTableElementMembers,
  columnDefinition: Codec<ColumnDefinition>,
  names: ElementLexical["names"],
): Codec<TableElement> => {
  const record = members as unknown as Readonly<Record<string, Codec<TableConstraint>>>;
  const union = memberUnion<TableConstraint>(
    members as unknown as Readonly<Record<string, Codec<never>>>,
    "table element",
  );
  const named = Object.entries(record).filter(([tag]) => !unnamed.has(tag));
  const namedExpected = "PRIMARY KEY, UNIQUE, FOREIGN KEY or CHECK after CONSTRAINT";
  return located(
    "TableElement",
    make<TableElement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* rejectForms(state, rejectedElements);
          if ((yield* take(state, words.constraint)) !== undefined) {
            const symbol = (yield* take(state, names.identifier))?.value;
            for (const [, codec] of named) {
              const found = yield* attempt(codec, state.cursor);
              if (found !== undefined) {
                state.cursor = found.next;
                state.nodes.push(...found.nodes);
                return finish(
                  state,
                  symbol === undefined ? found.value : { ...found.value, constraint: symbol },
                );
              }
            }
            return yield* rejectAt(state.cursor, namedExpected);
          }
          const constraint = yield* take(state, union);
          if (constraint !== undefined) {
            return finish(state, constraint.value);
          }
          const column = yield* take(state, columnDefinition);
          return column === undefined
            ? yield* Effect.fail(parseError(cursor, "column definition or table constraint"))
            : finish(state, column.value);
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value?._tag === "ColumnDefinition") {
            return yield* columnDefinition.encode(value);
          }
          const body = yield* union.encode(value);
          const symbol = (value as { readonly constraint?: unknown }).constraint;
          if (symbol === undefined || unnamed.has(value._tag)) {
            return body;
          }
          return `CONSTRAINT ${yield* names.identifier.encode(symbol as string)} ${body}`;
        }),
    }),
  );
};
