// CREATE VIRTUAL TABLE. SQLite passes each module argument to the module unread, as the text from
// its first to its last token: the one place where the grammar keeps a token sequence.
import { Effect, Result } from "effect";

import { EncodeError, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, ParseError, Read } from "@uncutsql/codec";

import { ifNotExists } from "../operators/flag.ts";
import { keyword } from "../operators/keyword.ts";
import { statement, words } from "../operators/statement-words.ts";
import { skipSqliteTrivia, trivia } from "../operators/trivia.ts";
import type { SqliteLexical } from "./lexical.ts";

/** One SQLite token of a module argument, as written. */
export interface ModuleToken {
  /**
   * Whitespace or comments separate it from the token before it. A module reads the argument as
   * text, so their presence is kept; they are written as one space.
   */
  readonly spaced?: true;
  readonly text: string;
}

/** The tokens of one module argument. SQLite accepts an empty one and does not pass it on. */
export type ModuleArgument = readonly ModuleToken[];

/** `CREATE VIRTUAL TABLE [IF NOT EXISTS] [schema.]name USING module [(argument, …)]`. */
export interface CreateVirtualTable {
  readonly _tag: "CreateVirtualTable";
  /** Absent without parentheses; empty for `()`. */
  readonly arguments?: readonly ModuleArgument[];
  readonly ifNotExists?: true;
  readonly module: string;
  readonly name: string;
  readonly schema?: string;
}

/**
 * One SQLite token: a quoted token, blob, number, word, variable or operator. A number or blob
 * that SQLite does not read matches nothing.
 */
const token =
  /'(?:[^'\0]|'')*'|"(?:[^"\0]|"")*"|`(?:[^`\0]|``)*`|\[[^\]\0]*\]|[xX]'(?:[0-9A-Fa-f]{2})*'|(?:0[xX][0-9A-Fa-f](?:_?[0-9A-Fa-f])*|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?)(?![A-Za-z_0-9$\u0080-￿])|(?![xX]')[A-Za-z_\u0080-￿][A-Za-z_0-9$\u0080-￿]*|\?\d*|[$@:#][A-Za-z_0-9$\u0080-￿]+|->>|->|\|\||<<|<=|<>|>>|>=|==|!=|[-+*/%=<>|&~.;,()]/y;

/** The arguments from the `(` at `cursor` to its `)`. */
const readArguments = (cursor: Cursor): Effect.Effect<Read<ModuleArgument[]>, ParseError> => {
  const { source } = cursor;
  let current: ModuleToken[] = [];
  const found: ModuleArgument[] = [current];
  let offset = cursor.offset + 1;
  let depth = 0;
  for (;;) {
    const start = skipSqliteTrivia(source, offset);
    token.lastIndex = start;
    const text = token.exec(source)?.[0];
    if (text === undefined) {
      const expected = start < source.length ? "module argument token" : '")"';
      return Effect.fail(parseError({ ...cursor, offset: start }, expected, true));
    }
    const spaced = start > offset && current.length > 0;
    offset = start + text.length;
    if (depth === 0 && text === ")") {
      // `()` has no argument.
      const empty = found.length === 1 && current.length === 0;
      return Effect.succeed(read(empty ? [] : found, { ...cursor, offset }));
    }
    if (depth === 0 && text === ",") {
      current = [];
      found.push(current);
      continue;
    }
    depth += text === "(" ? 1 : text === ")" ? -1 : 0;
    current.push(spaced ? { spaced, text } : { text });
  }
};

/** The arguments of a parenthesized list, as the statement reads it. */
export const tokenizeArguments = (source: string): Effect.Effect<ModuleArgument[], ParseError> =>
  Effect.map(readArguments({ offset: 0, source }), (result) => result.value);

const sameArguments = (left: readonly ModuleArgument[], right: readonly ModuleArgument[]) =>
  left.length === right.length &&
  left.every(
    (argument, index) =>
      argument.length === right[index]!.length &&
      argument.every(
        ({ spaced, text }, at) =>
          spaced === right[index]![at]!.spaced && text === right[index]![at]!.text,
      ),
  );

/** The parenthesized arguments, which must read back as they are. */
const writeArguments = (value: readonly ModuleArgument[]): Effect.Effect<string, EncodeError> => {
  const list = value
    .map((argument) => argument.map(({ spaced, text }) => (spaced ? ` ${text}` : text)).join(""))
    .join(", ");
  const source = `(${list})`;
  return Effect.flatMap(Effect.result(readArguments({ offset: 0, source })), (result) =>
    Result.isSuccess(result) &&
    result.success.next.offset === source.length &&
    sameArguments(result.success.value, value)
      ? Effect.succeed(source)
      : Effect.fail(new EncodeError({ message: "Invalid virtual table module arguments" })),
  );
};

const createKeyword = keyword("CREATE");
const virtualKeyword = keyword("VIRTUAL");
const tableKeyword = keyword("TABLE");
const usingKeyword = keyword("USING");

export const createVirtualTableRule = ({
  names: { bareName },
  tableReference,
}: SqliteLexical): Codec<CreateVirtualTable> =>
  statement<CreateVirtualTable>(
    "CreateVirtualTable",
    (cursor) =>
      Effect.gen(function* () {
        const virtual = yield* virtualKeyword.decode((yield* createKeyword.decode(cursor)).next);
        const guard = yield* ifNotExists.decode((yield* tableKeyword.decode(virtual.next)).next);
        const reference = yield* tableReference.decode(guard.next);
        const module = yield* bareName.decode((yield* usingKeyword.decode(reference.next)).next);
        const base: CreateVirtualTable = {
          _tag: "CreateVirtualTable",
          ...(guard.value ? { ifNotExists: true } : {}),
          ...reference.value,
          module: module.value,
        };
        const nodes = [...reference.nodes, ...module.nodes];
        const open = (yield* trivia.decode(module.next)).next;
        if (open.source[open.offset] !== "(") {
          return read(base, module.next, nodes);
        }
        const list = yield* readArguments(open);
        return read<CreateVirtualTable>({ ...base, arguments: list.value }, list.next, nodes);
      }),
    (value) =>
      Effect.gen(function* () {
        const name = yield* tableReference.encode({
          name: value.name,
          ...(value.schema === undefined ? {} : { schema: value.schema }),
        });
        const module = yield* bareName.encode(value.module);
        const list = value.arguments === undefined ? "" : yield* writeArguments(value.arguments);
        return words(
          "CREATE VIRTUAL TABLE",
          value.ifNotExists && "IF NOT EXISTS",
          name,
          "USING",
          module + list,
        );
      }),
  );
