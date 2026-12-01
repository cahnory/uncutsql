import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { attempt, encodeError } from "../expression/members.ts";
import type { MysqlSyntax } from "../syntax.ts";
import {
  anyOf,
  encodeTableName,
  finish,
  member,
  memberUnion,
  need,
  nonEmpty,
  outOfScope,
  peek,
  reader,
  take,
  unsupported,
} from "./clauses.ts";
import type { Reader, RejectedForm } from "./clauses.ts";
import { decodeParenthesized, rejectedEnforcement } from "./column-attributes.ts";
import type { ElementLexical } from "./column-attributes.ts";
import type {
  CheckElement,
  ColumnDefinition,
  ColumnKeyPart,
  ExpressionKeyPart,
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

const elementWords = ({ keyword, phrase }: MysqlSyntax) => ({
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
});

/** The index forms outside the subset, shared with CREATE INDEX. */
export interface IndexForms {
  /** Index options after the key parts. */
  readonly rejectedIndexOptions: readonly RejectedForm[];
  /** `USING BTREE | HASH` before the key parts. */
  readonly rejectedIndexType: readonly RejectedForm[];
}

/** Builds the rejected index forms of a syntax record. */
export const indexForms = ({ keyword, phrase }: MysqlSyntax): IndexForms => {
  const rejectedIndexType = [outOfScope(keyword("USING"), "USING BTREE | HASH")];
  return {
    rejectedIndexOptions: [
      ...rejectedIndexType,
      outOfScope(keyword("KEY_BLOCK_SIZE"), "KEY_BLOCK_SIZE"),
      outOfScope(phrase("WITH PARSER"), "WITH PARSER"),
      outOfScope(keyword("COMMENT"), "COMMENT"),
      outOfScope(keyword("VISIBLE"), "VISIBLE"),
      outOfScope(keyword("INVISIBLE"), "INVISIBLE"),
      outOfScope(keyword("ENGINE_ATTRIBUTE"), "ENGINE_ATTRIBUTE"),
      outOfScope(keyword("SECONDARY_ENGINE_ATTRIBUTE"), "SECONDARY_ENGINE_ATTRIBUTE"),
    ],
    rejectedIndexType,
  };
};

/** Elements outside the subset. */
const rejectedElements = ({ keyword }: MysqlSyntax): readonly RejectedForm[] => [
  outOfScope(keyword("FULLTEXT"), "FULLTEXT"),
  outOfScope(keyword("SPATIAL"), "SPATIAL"),
  outOfScope(keyword("LIKE"), "LIKE"),
];

const referentialActions: ReadonlySet<string> = new Set<ReferentialAction>([
  "RESTRICT",
  "CASCADE",
  "SET NULL",
  "NO ACTION",
]);

/** Reads a referential action with the tokens of `syntax`. */
const actionDecoder = (syntax: MysqlSyntax) => {
  const { keyword, phrase, rejectAt, rejectForms } = syntax;
  const actions: readonly (readonly [Codec<void>, ReferentialAction])[] = [
    [keyword("RESTRICT"), "RESTRICT"],
    [keyword("CASCADE"), "CASCADE"],
    [phrase("SET NULL"), "SET NULL"],
    [phrase("NO ACTION"), "NO ACTION"],
  ];
  const rejectedActions: readonly RejectedForm[] = [
    outOfScope(phrase("SET DEFAULT"), "SET DEFAULT (InnoDB rejects it)"),
  ];
  return (state: Reader): Effect.Effect<ReferentialAction, ParseError> =>
    Effect.gen(function* () {
      yield* rejectForms(state, rejectedActions);
      for (const [codec, action] of actions) {
        if ((yield* take(state, codec)) !== undefined) {
          return action;
        }
      }
      return yield* rejectAt(state.cursor, "RESTRICT, CASCADE, SET NULL or NO ACTION");
    });
};

const encodeAction = (action: ReferentialAction | undefined, clause: string) =>
  action === undefined
    ? Effect.succeed("")
    : referentialActions.has(action)
      ? Effect.succeed(` ${clause} ${action}`)
      : encodeError(`Unknown referential action ${String(action)}`);

/**
 * The key-part forms before `[ASC | DESC]`, tried in record order. Each member reads from the
 * start of the key part's first token; the key part reads and writes the order.
 */
export interface MysqlKeyPartMembers {
  /** `column [(length)]`. */
  readonly Column: Codec<ColumnKeyPart>;
  /** `(expr)`: a functional key part. */
  readonly Expression: Codec<ExpressionKeyPart>;
}

/** Builds MySQL's key-part forms: a column with an optional prefix length, or `(expr)`. */
export const mysqlKeyPartMembers = ({
  expression,
  names,
  syntax,
}: ElementLexical): MysqlKeyPartMembers => {
  const { closeParen, integer, openParen } = syntax;
  return {
    Column: make<ColumnKeyPart>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const column = (yield* take(state, names.identifier))?.value;
          if (column === undefined) {
            return yield* Effect.fail(parseError(cursor, "key part"));
          }
          if ((yield* take(state, openParen)) === undefined) {
            return finish(state, { column });
          }
          const length = yield* need(state, integer);
          yield* need(state, closeParen);
          return finish(state, { column, length });
        }),
      encode: (part) =>
        Effect.gen(function* () {
          const text = yield* names.identifier.encode(part.column);
          return part.length === undefined
            ? text
            : `${text}(${yield* integer.encode(part.length)})`;
        }),
    }),
    Expression: make<ExpressionKeyPart>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, openParen)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "key part"));
          }
          const value = yield* need(state, expression);
          yield* need(state, closeParen);
          return finish(state, { expression: value });
        }),
      encode: (part) => Effect.map(expression.encode(part.expression), (text) => `(${text})`),
    }),
  };
};

/**
 * A member that reads what `member` reads and refuses it: a committed error with `message` at the
 * cursor it is given. Writing it fails with `message`.
 */
export const rejectingMember = <A>(member: Codec<A>, message: string): Codec<A> =>
  make<A>({
    decode: (cursor) =>
      Effect.flatMap(member.decode(cursor), () => Effect.fail(parseError(cursor, message, true))),
    encode: () => encodeError(message),
  });

/** `column [(length)] [ASC | DESC]` or `(expr) [ASC | DESC]`, through the key-part members. */
const keyPart = (members: MysqlKeyPartMembers, syntax: MysqlSyntax): Codec<KeyPart> => {
  const { tokenStart } = syntax;
  const words = elementWords(syntax);
  const forms: readonly Codec<KeyPart>[] = Object.values(members);
  return make<KeyPart>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(yield* tokenStart(cursor));
        let part: KeyPart | undefined;
        for (const form of forms) {
          part = (yield* take(state, form))?.value;
          if (part !== undefined) {
            break;
          }
        }
        if (part === undefined) {
          return yield* Effect.fail(parseError(cursor, "key part"));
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
        const text =
          "expression" in part
            ? yield* members.Expression.encode(part)
            : yield* members.Column.encode(part);
        if (part.order === undefined) {
          return text;
        }
        return part.order === "ASC" || part.order === "DESC"
          ? `${text} ${part.order}`
          : yield* encodeError(`Unknown key order ${String(part.order)}`);
      }),
  });
};

/** `( key_part [, …] )`, at least one, read through the key-part members. */
export const keyPartList = (
  members: MysqlKeyPartMembers,
  syntax: MysqlSyntax,
): Codec<readonly KeyPart[]> => {
  const { closeParen, comma, openParen } = syntax;
  const part = keyPart(members, syntax);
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
 * Builds the MySQL table constraint and index forms over the assembly's key-part list: CHECK reads
 * the full expression. Forms are tried in record order.
 */
export const mysqlTableElementMembers = (
  lexical: ElementLexical,
  keyParts: Codec<readonly KeyPart[]>,
): MysqlTableElementMembers => {
  const { expression, names, syntax } = lexical;
  const { decodeTableName, nameList, openParen, rejectAt, rejectForms } = syntax;
  const words = elementWords(syntax);
  const { rejectedIndexOptions, rejectedIndexType } = indexForms(syntax);
  const enforcement = rejectedEnforcement(syntax);
  const rejectedMatch: readonly RejectedForm[] = [
    outOfScope(words.match, "MATCH (InnoDB ignores it)"),
  ];
  const decodeAction = actionDecoder(syntax);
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
          const value = yield* decodeParenthesized(syntax, expression, state);
          yield* rejectForms(state, enforcement);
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
  syntax: MysqlSyntax,
): Codec<TableElement> => {
  const record = members as unknown as Readonly<Record<string, Codec<TableConstraint>>>;
  const union = memberUnion<TableConstraint>(
    members as unknown as Readonly<Record<string, Codec<never>>>,
    "table element",
  );
  const named = Object.entries(record).filter(([tag]) => !unnamed.has(tag));
  const namedExpected = "PRIMARY KEY, UNIQUE, FOREIGN KEY or CHECK after CONSTRAINT";
  const { rejectAt, rejectForms } = syntax;
  const elements = rejectedElements(syntax);
  const words = elementWords(syntax);
  return located(
    "TableElement",
    make<TableElement>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* rejectForms(state, elements);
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
