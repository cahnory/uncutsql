import { Effect } from "effect";

import { attempt, encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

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
  wrapNodes,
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
  IndexType,
  IndexUsing,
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

/** Whether a grammar keeps an index type of `USING`, or refuses it with a committed error. */
export type IndexTypeRule =
  | { readonly _tag: "Accepted" }
  | { readonly _tag: "Rejected"; readonly message: string };

/** The index types of `USING`, each with its rule (ADR 0021 Decisions 1 and 2). */
export type MysqlIndexTypes = Readonly<Record<IndexType, IndexTypeRule>>;

/** MySQL's `USING HASH`: InnoDB builds a BTREE and keeps no type (ADR 0021 Decision 2). */
const hashIndexMessage = unsupported(
  "USING HASH (InnoDB in MySQL builds a BTREE index and does not keep the type)",
);

/** A primary key is not a model index, so it has no index type to keep (ADR 0021 Decision 2). */
const hashPrimaryKeyMessage = unsupported(
  "PRIMARY KEY … USING HASH (the primary key has no index type in the model)",
);

/** MySQL's index types: `BTREE` accepted, `HASH` refused. */
export const mysqlIndexTypes = (): MysqlIndexTypes => ({
  BTREE: { _tag: "Accepted" },
  HASH: { _tag: "Rejected", message: hashIndexMessage },
});

/** A frozen copy of an index type record, checked to hold every type. */
export const copyIndexTypes = (types: MysqlIndexTypes): MysqlIndexTypes =>
  Object.freeze({ BTREE: { ...types.BTREE }, HASH: { ...types.HASH } });

/** The index forms shared with CREATE INDEX. */
export interface IndexForms {
  /**
   * The key parts and their index options: `(key_part, …)`, then at most one `USING`, after
   * `before` when one was read there. A second `USING` is a committed error.
   */
  readonly decodeKeysWithUsing: (
    state: Reader,
    keyParts: Codec<readonly KeyPart[]>,
    before: IndexUsing | undefined,
  ) => Effect.Effect<
    { readonly parts: readonly KeyPart[]; readonly using: IndexUsing | undefined },
    ParseError
  >;
  /** Reads an optional `USING BTREE | HASH` at `position`; a refused type is a committed error. */
  readonly decodeUsing: (
    state: Reader,
    position: IndexUsing["position"],
  ) => Effect.Effect<IndexUsing | undefined, ParseError>;
  /** Writes `USING type` at `position` (with a leading space), or nothing. */
  readonly encodeUsing: (
    using: IndexUsing | undefined,
    position: IndexUsing["position"],
  ) => Effect.Effect<string, EncodeError>;
  /** Index options after the key parts, other than `USING`. */
  readonly rejectedIndexOptions: readonly RejectedForm[];
}

/** Builds the index forms of a syntax record under the grammar's index types. */
export const indexForms = (
  { keyword, phrase, rejectAt, rejectForms }: MysqlSyntax,
  types: MysqlIndexTypes = mysqlIndexTypes(),
): IndexForms => {
  const using = keyword("USING");
  const words: readonly (readonly [Codec<void>, IndexType])[] = [
    [keyword("BTREE"), "BTREE"],
    [keyword("HASH"), "HASH"],
  ];
  const rejectedTypes: readonly RejectedForm[] = [outOfScope(keyword("RTREE"), "USING RTREE")];
  const rejectedIndexOptions: readonly RejectedForm[] = [
    outOfScope(keyword("KEY_BLOCK_SIZE"), "KEY_BLOCK_SIZE"),
    outOfScope(phrase("WITH PARSER"), "WITH PARSER"),
    outOfScope(keyword("COMMENT"), "COMMENT"),
    outOfScope(keyword("VISIBLE"), "VISIBLE"),
    outOfScope(keyword("INVISIBLE"), "INVISIBLE"),
    outOfScope(keyword("ENGINE_ATTRIBUTE"), "ENGINE_ATTRIBUTE"),
    outOfScope(keyword("SECONDARY_ENGINE_ATTRIBUTE"), "SECONDARY_ENGINE_ATTRIBUTE"),
  ];
  const decodeUsing = (state: Reader, position: IndexUsing["position"]) =>
    Effect.gen(function* () {
      if ((yield* take(state, using)) === undefined) {
        return undefined;
      }
      yield* rejectForms(state, rejectedTypes);
      for (const [codec, type] of words) {
        const at = state.cursor;
        if ((yield* take(state, codec)) !== undefined) {
          const rule = types[type];
          return rule._tag === "Rejected" ? yield* rejectAt(at, rule.message) : { position, type };
        }
      }
      return yield* rejectAt(state.cursor, "BTREE or HASH");
    });
  const encodeUsing = (value: IndexUsing | undefined, position: IndexUsing["position"]) => {
    if (value === undefined || value.position !== position) {
      return value === undefined || value.position === "before" || value.position === "after"
        ? Effect.succeed("")
        : encodeError(`Unknown USING position ${String(value.position)}`);
    }
    const rule: IndexTypeRule | undefined = Object.hasOwn(types, value.type)
      ? types[value.type]
      : undefined;
    return rule === undefined
      ? encodeError(`Unknown index type ${String(value.type)}`)
      : rule._tag === "Rejected"
        ? encodeError(rule.message)
        : Effect.succeed(` USING ${value.type}`);
  };
  const decodeKeysWithUsing = (
    state: Reader,
    keyParts: Codec<readonly KeyPart[]>,
    before: IndexUsing | undefined,
  ) =>
    Effect.gen(function* () {
      const parts = yield* need(state, keyParts);
      yield* rejectForms(state, rejectedIndexOptions);
      const at = state.cursor;
      const after = yield* decodeUsing(state, "after");
      if (after !== undefined && before !== undefined) {
        return yield* rejectAt(at, unsupported("a second USING on the same index"));
      }
      yield* rejectForms(state, rejectedIndexOptions);
      if (after !== undefined && (yield* peek(state, using))) {
        return yield* rejectAt(state.cursor, unsupported("a second USING on the same index"));
      }
      return { parts, using: before ?? after };
    });
  return { decodeKeysWithUsing, decodeUsing, encodeUsing, rejectedIndexOptions };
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
  const { closeParen, integer, openParen, tokenStart } = syntax;
  return {
    Column: make<ColumnKeyPart>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          const from = state.nodes.length;
          const start = (yield* tokenStart(state.cursor)).offset;
          const column = (yield* take(state, names.identifier))?.value;
          if (column === undefined) {
            return yield* Effect.fail(parseError(cursor, "key part"));
          }
          // Source-map role only: a bare column key part is wrapped as IndexColumn around its name
          // token (an optional prefix length stays outside), so adapters find key columns by kind;
          // functional key parts never carry the role. Values and encoded bytes are unchanged.
          wrapNodes(state, from, "IndexColumn", start);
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

/**
 * `( key_part [, …] )`, at least one, read through the key-part members. With `kind`, each part is
 * wrapped in one source-map node of that kind, from the part's first token to its last (form and
 * order), so adapters read terms by kind rather than sibling order. Values and encoded bytes are
 * unchanged.
 */
export const keyPartList = (
  members: MysqlKeyPartMembers,
  syntax: MysqlSyntax,
  kind?: string,
): Codec<readonly KeyPart[]> => {
  const { closeParen, comma, openParen, tokenStart } = syntax;
  const part = keyPart(members, syntax);
  return make<readonly KeyPart[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader((yield* openParen.decode(cursor)).next);
        const parts: KeyPart[] = [];
        do {
          // The wrap starts at the part's first token; without a `kind` the read is as before.
          const start =
            kind === undefined ? state.cursor.offset : (yield* tokenStart(state.cursor)).offset;
          const from = state.nodes.length;
          parts.push(yield* need(state, part));
          if (kind !== undefined) {
            wrapNodes(state, from, kind, start);
          }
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
  indexTypes: MysqlIndexTypes = mysqlIndexTypes(),
): MysqlTableElementMembers => {
  const { expression, names, syntax } = lexical;
  const { decodeTableName, keyword, nameList, openParen, rejectAt, rejectForms } = syntax;
  const words = elementWords(syntax);
  const { decodeKeysWithUsing, decodeUsing, encodeUsing } = indexForms(syntax, indexTypes);
  const using = keyword("USING");
  const enforcement = rejectedEnforcement(syntax);
  const rejectedMatch: readonly RejectedForm[] = [
    outOfScope(words.match, "MATCH (InnoDB ignores it)"),
  ];
  const decodeAction = actionDecoder(syntax);
  // Source-map roles only: the key's own list is ConstraintColumns and the referenced list is
  // ReferencedColumns. Values and encoded bytes are unchanged.
  const columns = nameList(names, "ConstraintColumns");
  const referencedColumns = nameList(names, "ReferencedColumns");
  const optionalName = (value: string | undefined) =>
    value === undefined
      ? Effect.succeed("")
      : Effect.map(names.identifier.encode(value), (text) => ` ${text}`);
  /**
   * `[USING …] (key_part, …) [USING …]`, after the name, as `{ keyParts, using? }`. A primary
   * key refuses `USING HASH`, whose type the model cannot keep.
   */
  const decodeKeys = (state: Reader, primary = false) =>
    Effect.gen(function* () {
      const at = state.cursor;
      const before = yield* decodeUsing(state, "before");
      const { parts, using: found } = yield* decodeKeysWithUsing(state, keyParts, before);
      if (primary && found?.type === "HASH") {
        return yield* rejectAt(at, hashPrimaryKeyMessage);
      }
      return { keyParts: parts, ...(found === undefined ? {} : { using: found }) };
    });
  /** `[USING …] (key_part, …) [USING …]`, with a leading space. */
  const encodeKeys = (value: {
    readonly keyParts: readonly KeyPart[];
    readonly using?: IndexUsing;
  }) =>
    Effect.gen(function* () {
      const before = yield* encodeUsing(value.using, "before");
      const parts = yield* keyParts.encode(value.keyParts);
      const after = yield* encodeUsing(value.using, "after");
      return `${before} ${parts}${after}`;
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
          const referenced = yield* need(state, referencedColumns);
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
          const referenced = yield* referencedColumns.encode(value.referencedColumns);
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
          if ((yield* peek(state, openParen)) || (yield* peek(state, using))) {
            return yield* rejectAt(state.cursor, unsupported("an unnamed INDEX"));
          }
          const name = yield* need(state, names.identifier);
          return { _tag: "Index" as const, ...(yield* decodeKeys(state)), name };
        }),
      (value: IndexElement) =>
        Effect.gen(function* () {
          const name = yield* names.identifier.encode(value.name);
          return `INDEX ${name}${yield* encodeKeys(value)}`;
        }),
    ),
    PrimaryKey: member(
      "PRIMARY KEY",
      words.primaryKey,
      (state) =>
        Effect.gen(function* () {
          if (yield* peek(state, names.identifier)) {
            return yield* rejectAt(state.cursor, unsupported("an index name after PRIMARY KEY"));
          }
          return { _tag: "PrimaryKey" as const, ...(yield* decodeKeys(state, true)) };
        }),
      (value: PrimaryKeyElement) =>
        value.using?.type === "HASH"
          ? encodeError(hashPrimaryKeyMessage)
          : Effect.map(encodeKeys(value), (text) => `PRIMARY KEY${text}`),
    ),
    Unique: member(
      "UNIQUE",
      words.unique,
      (state) =>
        Effect.gen(function* () {
          yield* take(state, words.index);
          const name = (yield* take(state, names.identifier))?.value;
          const keys = yield* decodeKeys(state);
          return {
            _tag: "Unique" as const,
            ...keys,
            ...(name === undefined ? {} : { name }),
          };
        }),
      (value: UniqueElement) =>
        Effect.gen(function* () {
          const name = yield* optionalName(value.name);
          return `UNIQUE KEY${name}${yield* encodeKeys(value)}`;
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
