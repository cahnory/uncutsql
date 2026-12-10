import { Data, Effect, Result } from "effect";

export interface Cursor {
  /** Zero-based UTF-16 offset. */
  readonly offset: number;
  readonly source: string;
}

/** A separate syntax tree: semantic values never contain parent links or source text. */
export interface SourceNode {
  readonly children: readonly SourceNode[];
  readonly end: number;
  readonly kind: string;
  readonly start: number;
}

export interface Read<A> {
  readonly next: Cursor;
  readonly nodes: readonly SourceNode[];
  readonly value: A;
}

interface ParseErrorFields {
  readonly committed: boolean;
  readonly expected: readonly string[];
  readonly offset: number;
}

/** What an error expects, built on first read: one form, a list, or two merged errors. */
type Expected = string | readonly string[] | readonly [ParseError, ParseError];

/**
 * A plain class, not an `Error`: backtracking creates and discards many of these, and capturing
 * a stack trace for each one dominated parse time. The stack would only show combinator
 * internals anyway. Line, column and `found` are derived from the source on first access,
 * because scanning the prefix for every discarded error made parsing quadratic. `expected` is
 * built on first read too: a merge keeps its two errors, and nearly every merged error is
 * discarded unread.
 */
export class ParseError {
  readonly _tag = "ParseError";
  /** With `message`, satisfies the structural `Error` type that dialect contracts require. */
  // fallow-ignore-next-line unused-class-member
  readonly name = "ParseError";
  readonly committed: boolean;
  readonly offset: number;
  readonly #source: string;
  #expected: Expected;
  #position: { readonly column: number; readonly line: number } | undefined;

  constructor(
    fields: Omit<ParseErrorFields, "expected"> & {
      readonly expected: Expected;
      readonly source: string;
    },
  ) {
    this.committed = fields.committed;
    this.#expected = fields.expected;
    this.offset = fields.offset;
    this.#source = fields.source;
  }

  /** The forms expected here, in first-seen order and without repeats. */
  get expected(): readonly string[] {
    const expected = this.#expected;
    if (typeof expected === "string") {
      this.#expected = [expected];
    } else if (expected.length === 2 && expected[0] instanceof ParseError) {
      const [left, right] = expected as readonly [ParseError, ParseError];
      this.#expected = [...new Set([...left.expected, ...right.expected])];
    }
    return this.#expected as readonly string[];
  }

  get line(): number {
    return this.#locate().line;
  }

  get column(): number {
    return this.#locate().column;
  }

  get found(): string {
    return this.offset >= this.#source.length
      ? "end of input"
      : JSON.stringify(this.#source.slice(this.offset, this.offset + 16));
  }

  get message(): string {
    return `Expected ${this.expected.join(" or ")} at ${this.line}:${this.column}, found ${this.found}`;
  }

  /** This error expecting what `other` expects too, at this error's offset. */
  mergedWith(other: ParseError): ParseError {
    return new ParseError({
      committed: this.committed,
      expected: [this, other],
      offset: this.offset,
      source: this.#source,
    });
  }

  /** Copy with some fields replaced, keeping the source. */
  with(fields: Partial<ParseErrorFields>): ParseError {
    return new ParseError({
      committed: this.committed,
      expected: this.#expected,
      offset: this.offset,
      source: this.#source,
      ...fields,
    });
  }

  // fallow-ignore-next-line unused-class-member
  toString(): string {
    return `ParseError: ${this.message}`;
  }

  toJSON() {
    return {
      _tag: this._tag,
      column: this.column,
      committed: this.committed,
      expected: this.expected,
      found: this.found,
      line: this.line,
      message: this.message,
      offset: this.offset,
    };
  }

  #locate(): { readonly column: number; readonly line: number } {
    if (this.#position === undefined) {
      const lines = this.#source.slice(0, this.offset).split(/\r\n|\r|\n/);
      this.#position = { column: (lines.at(-1)?.length ?? 0) + 1, line: lines.length };
    }
    return this.#position;
  }
}

export class EncodeError extends Data.TaggedError("EncodeError")<{
  readonly message: string;
}> {}

export interface Codec<A, E = never, R = never> {
  readonly decode: (cursor: Cursor) => Effect.Effect<Read<A>, ParseError | E, R>;
  readonly encode: (value: A) => Effect.Effect<string, EncodeError | E, R>;
  /**
   * The error `decode` certainly fails with at `cursor`, found without decoding, or `undefined`
   * when it may succeed or the codec cannot tell. Leaves that check their first token derive both
   * from one check; combinators that keep a member's first failure unchanged forward it. Choices
   * skip a member it refuses but still merge its error, so messages do not change.
   */
  readonly refuse?: Refusal;
}

/** See {@link Codec.refuse}. */
export type Refusal = (cursor: Cursor) => ParseError | undefined;

// Existential codec type, confined to heterogeneous combinator implementation.
// Public combinators recover each member's exact value, errors and requirements.
export type AnyCodec = Codec<any, any, any>;
export type Value<C> = C extends Codec<infer A, any, any> ? A : never;
export type Errors<C> = C extends Codec<any, infer E, any> ? E : never;
export type Requirements<C> = C extends Codec<any, any, infer R> ? R : never;

/** Suspend callbacks so codec construction and effect construction have no side effects. */
export const make = <A, E = never, R = never>(codec: Codec<A, E, R>): Codec<A, E, R> => ({
  decode: (cursor) => Effect.suspend(() => codec.decode(cursor)),
  encode: (value) => Effect.suspend(() => codec.encode(value)),
  ...(codec.refuse === undefined ? {} : { refuse: codec.refuse }),
});

/**
 * Ties a recursive knot. The thunk runs on the first decode or encode, not at construction, and
 * its codec is memoized in this instance's closure so later calls reuse it.
 */
export const lazy = <A, E = never, R = never>(thunk: () => Codec<A, E, R>): Codec<A, E, R> => {
  let memo: Codec<A, E, R> | undefined;
  const resolve = (): Codec<A, E, R> => {
    memo ??= thunk();
    return memo;
  };
  return make({
    decode: (cursor) => resolve().decode(cursor),
    encode: (value) => resolve().encode(value),
    refuse: (cursor) => resolve().refuse?.(cursor),
  });
};

export const read = <A>(value: A, next: Cursor, nodes: readonly SourceNode[] = []): Read<A> => ({
  next,
  nodes,
  value,
});

export const parseError = (
  cursor: Cursor,
  expected: string | readonly string[],
  committed = false,
): ParseError =>
  new ParseError({ committed, expected, offset: cursor.offset, source: cursor.source });

export const commitError = (error: ParseError): ParseError => error.with({ committed: true });

export const mergeErrors = (left: ParseError, right: ParseError): ParseError => {
  if (left.offset !== right.offset) {
    return left.offset > right.offset ? left : right;
  }
  return left.mergedWith(right);
};

/** Decodes `codec`, unless it refuses `cursor`: then fails with its refusal without decoding. */
export const decodeOrRefuse = <A, E, R>(
  codec: Pick<Codec<A, E, R>, "decode" | "refuse">,
  cursor: Cursor,
): Effect.Effect<Result.Result<Read<A>, ParseError | E>, never, R> => {
  const refused = codec.refuse?.(cursor);
  return refused === undefined
    ? Effect.result(codec.decode(cursor))
    : Effect.succeed(Result.fail(refused));
};
