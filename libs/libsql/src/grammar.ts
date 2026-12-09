import { Effect } from "effect";

import { EncodeError, make, parseError, transformEffect } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";
import { sqliteGrammar } from "@uncutsql/sqlite";
import type {
  ColumnConstraintsOverride,
  Expression,
  ExpressionMember,
  PrimaryExpressionsOverride,
  SqliteColumnConstraintMembers,
  SqliteGrammar,
  SqliteTableConstraintMembers,
  TableOption,
  TableOptionsOverride,
} from "@uncutsql/sqlite";

/** The table options of libSQL: SQLite's, then `RANDOM ROWID`. */
export type LibsqlTableOption = TableOption | "RANDOM ROWID";

/** The codecs of one libSQL grammar: SQLite's record, with libSQL's table options. */
export type LibsqlGrammar = SqliteGrammar<
  Expression,
  SqliteColumnConstraintMembers,
  SqliteTableConstraintMembers,
  LibsqlTableOption
>;

/** The pinned engine, named by every refusal (ADR 0017 Decision 1). */
const engine = "libSQL 0.9.30 (SQLite 3.45.1)";

/** L9: digit separators came with SQLite 3.46.0. */
export const digitSeparatorMessage = `a numeric literal without digit separators ('_'): ${engine} does not read them`;

/** L9: an expression as the RAISE message came with SQLite 3.47.0. */
export const raiseMessageMessage = `a string literal or a name as the RAISE message: ${engine} reads no other expression there`;

/**
 * SQLite 3.45.1 reads `RAISE(action, nm)`: a string, a name in any quoting, or a keyword that falls
 * back to a name, such as `CURRENT_TIME` and `TRUE`, all used as the message text.
 */
const isNameMessage = (message: Expression): boolean =>
  message._tag === "StringLiteral" ||
  message._tag === "KeywordLiteral" ||
  (message._tag === "ColumnReference" && message.parts.length === 1);

/**
 * What `codec` reads and writes, refusing a value for which `refused` holds: decoding fails with a
 * committed parse error at the start of the form, encoding with an encode error.
 */
const refusing = <A>(
  codec: Codec<A>,
  refused: (value: A) => boolean,
  message: string,
): Codec<A> => {
  // The mapping sees the value only: the codec is built per read, to place the error.
  const checked = (cursor: Cursor) =>
    transformEffect(codec, {
      decode: (value) =>
        refused(value) ? Effect.fail(parseError(cursor, message, true)) : Effect.succeed(value),
      encode: (value: A) => Effect.succeed(value),
    });
  return make<A>({
    decode: (cursor) => checked(cursor).decode(cursor),
    encode: (value) =>
      refused(value)
        ? Effect.fail(new EncodeError({ message: `Expected ${message}` }))
        : codec.encode(value),
  });
};

/** A primary expression member that refuses some of the nodes it reads. */
const refusingMember = <Node>(
  member: ExpressionMember<Node>,
  refused: (value: Node) => boolean,
  message: string,
): ExpressionMember<Node> => {
  const { decode, encode } = member;
  if (decode === undefined) {
    // oxlint-disable-next-line workspace/no-throw -- grammar construction from SQLite's code-authored members; a member without decode is a bug in our grammar
    throw new TypeError("a primary member reads its node");
  }
  const codec = refusing(make<Node>({ decode, encode }), refused, message);
  return { ...member, decode: codec.decode, encode: codec.encode };
};

const hasSeparator = (value: Expression): boolean =>
  value._tag === "NumericLiteral"
    ? value.value.includes("_")
    : value._tag === "UnaryExpression" && hasSeparator(value.operand);

/**
 * Numeric literals and RAISE messages, wherever an expression is read. A grouped DEFAULT reads the
 * expression; a bare one does not, so `columnConstraints` refuses it.
 */
const primaryExpressions: PrimaryExpressionsOverride = (base) => ({
  ...base,
  NumericLiteral: refusingMember(
    base.NumericLiteral,
    ({ value }) => value.includes("_"),
    digitSeparatorMessage,
  ),
  RaiseExpression: refusingMember(
    base.RaiseExpression,
    ({ message }) => message !== undefined && !isNameMessage(message),
    raiseMessageMessage,
  ),
});

/** `DEFAULT 1_000` and `DEFAULT -1_000`, which read a signed number or a literal directly. */
const columnConstraints: ColumnConstraintsOverride = (base) => ({
  ...base,
  Default: refusing(base.Default, ({ value }) => hasSeparator(value), digitSeparatorMessage),
});

const tableOptions: TableOptionsOverride<LibsqlTableOption> = (base) => [...base, "RANDOM ROWID"];

/**
 * Builds an independent libSQL 0.9.30 grammar: SQLite's assembly with `RANDOM ROWID`, and without
 * the digit separators and RAISE message expressions that SQLite added after 3.45.1. Each call
 * builds its own frozen record of codecs; nothing is registered or shared.
 */
export const libsqlGrammar = (): LibsqlGrammar =>
  sqliteGrammar({ columnConstraints, primaryExpressions, tableOptions });

/** The default grammar. The published codecs are its fields. */
export const grammar: LibsqlGrammar = libsqlGrammar();

/** The expression of the default grammar. */
export const expression: Codec<Expression> = grammar.expression;

/** A schema document of the default grammar. */
export const schema: LibsqlGrammar["schema"] = grammar.schema;

/** `CREATE TABLE` with explicit columns, of the default grammar. */
export const createTable: LibsqlGrammar["createTable"] = grammar.createTable;
