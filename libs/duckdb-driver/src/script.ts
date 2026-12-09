// The script protocol of ADR 0014 Decision 3: split, envelope, allowlist and reserved names. This
// targets trusted, checksummed, generated migrations; it is not a sandbox for arbitrary SQL.
import { Effect } from "effect";

import { skipDuckdbTrivia } from "@uncutsql/duckdb/tokens";

import { DuckdbExecutionError } from "./error.ts";

type Token =
  /** An unquoted key word or identifier, folded to lower case. */
  | { readonly end: number; readonly kind: "word"; readonly start: number; readonly value: string }
  /** A `"…"` or `` `…` `` name, unescaped. */
  | {
      readonly end: number;
      readonly kind: "quoted";
      readonly start: number;
      readonly value: string;
    }
  /** A `'…'` string. */
  | { readonly end: number; readonly kind: "string"; readonly start: number }
  /** A number, an operator character or a punctuation mark. */
  | {
      readonly end: number;
      readonly kind: "symbol";
      readonly start: number;
      readonly value: string;
    };

interface Statement {
  readonly number: number;
  readonly sql: string;
  readonly tokens: readonly Token[];
}

/** One statement of a migration script, numbered from 1 over the whole script. */
export interface ScriptStatement {
  readonly number: number;
  readonly sql: string;
}

/** A script that fails the protocol: "Invalid migration script: <reason>". */
const invalid = (reason: string, statementNumber?: number) =>
  new DuckdbExecutionError({
    message: `Invalid migration script: ${reason}`,
    ...(statementNumber === undefined ? {} : { statementNumber }),
  });

const word = /[A-Za-z_\u0080-￿][A-Za-z0-9_$\u0080-￿]*/y;
const number = /[0-9][A-Za-z0-9_.]*/y;
const dollarTag = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

const match = (pattern: RegExp, source: string, offset: number): string | undefined => {
  pattern.lastIndex = offset;
  return pattern.exec(source)?.[0];
};

/** One line of at most 80 characters of a statement, for error messages. */
export const excerpt = (sql: string): string => {
  const line = sql.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
};

const describeQuote = (quote: string) =>
  quote === "'" ? "string literal" : quote === '"' ? "quoted identifier" : "backtick identifier";

/** Splits a script into statements at the semicolons outside comments, strings and names. */
const split = (source: string): Effect.Effect<readonly Statement[], DuckdbExecutionError> => {
  const statements: Statement[] = [];
  let tokens: Token[] = [];
  const flush = () => {
    if (tokens.length > 0) {
      statements.push({
        number: statements.length + 1,
        sql: source.slice(tokens[0]!.start, tokens.at(-1)!.end),
        tokens,
      });
    }
    tokens = [];
  };
  const fail = (problem: string, start: number) => {
    const sql = source.slice(tokens[0]?.start ?? start, start + 40);
    const current = statements.length + 1;
    return Effect.fail(
      invalid(`statement ${current}: ${problem} at offset ${start}: ${excerpt(sql)}`, current),
    );
  };
  /**
   * The offset after the quoted token opened at `start`, or undefined when it is unterminated; a
   * doubled quote is an escaped quote.
   */
  const quotedEnd = (start: number, quote: string): number | undefined => {
    let offset = start + 1;
    while (offset < source.length) {
      if (source[offset] === quote) {
        if (source[offset + 1] !== quote) {
          return offset + 1;
        }
        offset += 2;
      } else {
        offset++;
      }
    }
    return undefined;
  };
  let offset = 0;
  while ((offset = skipDuckdbTrivia(source, offset)) < source.length) {
    const start = offset;
    const char = source[start]!;
    if (source.startsWith("/*", start)) {
      const close = source.indexOf("*/", start + 2);
      const inner = source.indexOf("/*", start + 2);
      return fail(
        inner >= 0 && (close < 0 || inner < close)
          ? "nested block comment"
          : "unterminated block comment",
        start,
      );
    }
    if (char === ";") {
      flush();
      offset++;
      continue;
    }
    const name = match(word, source, start);
    if (name !== undefined) {
      if ((name === "e" || name === "E") && source[start + 1] === "'") {
        return fail("e'…' strings are not supported", start);
      }
      offset = start + name.length;
      tokens.push({ end: offset, kind: "word", start, value: name.toLowerCase() });
    } else if (char === "'") {
      const end = quotedEnd(start, "'");
      if (end === undefined) {
        return fail(`unterminated ${describeQuote("'")}`, start);
      }
      offset = end;
      tokens.push({ end: offset, kind: "string", start });
    } else if (char === '"' || char === "`") {
      const end = quotedEnd(start, char);
      if (end === undefined) {
        return fail(`unterminated ${describeQuote(char)}`, start);
      }
      offset = end;
      tokens.push({
        end: offset,
        kind: "quoted",
        start,
        value: source.slice(start + 1, offset - 1).replaceAll(char + char, char),
      });
    } else if (char === "$" && match(dollarTag, source, start) !== undefined) {
      return fail("dollar-quoted strings are not supported", start);
    } else {
      const digits = match(number, source, start);
      offset = start + (digits?.length ?? 1);
      tokens.push({ end: offset, kind: "symbol", start, value: source.slice(start, offset) });
    }
  }
  flush();
  return Effect.succeed(statements);
};

const historyTable = "__uncutsql_migrations";
const reservedPrefix = "__uncutsql_";
const copyName = /^__uncutsql_copy_[1-9][0-9]*$/;

const wordAt = (tokens: readonly Token[], index: number): string | undefined => {
  const token = tokens[index];
  return token?.kind === "word" ? token.value : undefined;
};

const symbolAt = (tokens: readonly Token[], index: number): string | undefined => {
  const token = tokens[index];
  return token?.kind === "symbol" ? token.value : undefined;
};

const isCopyName = (token: Token | undefined) =>
  token?.kind === "quoted" && copyName.test(token.value);

/** Whether `temp."__uncutsql_copy_<n>"` starts at `index`. */
const isTempCopy = (tokens: readonly Token[], index: number) =>
  wordAt(tokens, index) === "temp" &&
  symbolAt(tokens, index + 1) === "." &&
  isCopyName(tokens[index + 2]);

/**
 * The index of the copy's name when the statement is one of the rebuild copy forms:
 * `CREATE TEMPORARY TABLE "__uncutsql_copy_<n>" AS SELECT …`, `INSERT INTO … SELECT … FROM
 * temp."__uncutsql_copy_<n>"` or exactly `DROP TABLE temp."__uncutsql_copy_<n>"`.
 */
const copyIndex = (tokens: readonly Token[]): number | undefined => {
  const [first, second, third] = [0, 1, 2].map((index) => wordAt(tokens, index));
  if (
    first === "create" &&
    second === "temporary" &&
    third === "table" &&
    isCopyName(tokens[3]) &&
    wordAt(tokens, 4) === "as" &&
    wordAt(tokens, 5) === "select"
  ) {
    return 3;
  }
  const last = tokens.length - 1;
  if (
    first === "insert" &&
    second === "into" &&
    tokens.some((_, index) => wordAt(tokens, index) === "select") &&
    wordAt(tokens, last - 3) === "from" &&
    isTempCopy(tokens, last - 2)
  ) {
    return last;
  }
  if (first === "drop" && second === "table" && tokens.length === 5 && isTempCopy(tokens, 2)) {
    return 4;
  }
  return undefined;
};

/** Decision 4's guard: `SELECT error('…') FROM … LIMIT 1`. */
const isGuard = (tokens: readonly Token[]): boolean =>
  wordAt(tokens, 0) === "select" &&
  wordAt(tokens, 1) === "error" &&
  symbolAt(tokens, 2) === "(" &&
  tokens[3]?.kind === "string" &&
  symbolAt(tokens, 4) === ")" &&
  wordAt(tokens, 5) === "from" &&
  wordAt(tokens, tokens.length - 2) === "limit" &&
  symbolAt(tokens, tokens.length - 1) === "1";

const isName = (token: Token | undefined) => token?.kind === "word" || token?.kind === "quoted";

/** Whether a `CREATE TABLE` names its table and then opens its element list (no `AS`). */
const definesColumns = (tokens: readonly Token[]): boolean => {
  let index = 2;
  if (wordAt(tokens, 2) === "if" && wordAt(tokens, 3) === "not" && wordAt(tokens, 4) === "exists") {
    index = 5;
  }
  if (!isName(tokens[index])) {
    return false;
  }
  index++;
  while (symbolAt(tokens, index) === "." && isName(tokens[index + 1])) {
    index += 2;
  }
  return symbolAt(tokens, index) === "(";
};

/** Whether the leading key words are allowed (Decision 3, step 3). */
const allowed = (tokens: readonly Token[]): boolean => {
  const [first, second, third] = [0, 1, 2].map((index) => wordAt(tokens, index));
  switch (first) {
    case "create":
      return (
        second === "schema" ||
        second === "view" ||
        second === "index" ||
        (second === "unique" && third === "index") ||
        (second === "table" && definesColumns(tokens))
      );
    case "drop":
      return second === "schema" || second === "table" || second === "view" || second === "index";
    case "alter":
      return second === "table";
    default:
      return false;
  }
};

const statementError = (statement: Statement, problem: string) =>
  Effect.fail(
    invalid(
      `statement ${statement.number} ${problem}: ${excerpt(statement.sql)}`,
      statement.number,
    ),
  );

const checkStatement = (statement: Statement): Effect.Effect<void, DuckdbExecutionError> => {
  const { tokens } = statement;
  const copy = copyIndex(tokens);
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== "word" && token.kind !== "quoted") {
      continue;
    }
    const name = token.value.toLowerCase();
    if (name === historyTable) {
      return statementError(statement, `cannot access the applied-history table ${historyTable}`);
    }
    if (name.startsWith(reservedPrefix) && index !== copy) {
      return statementError(
        statement,
        `uses the reserved identifier ${JSON.stringify(token.value)}`,
      );
    }
  }
  if (copy === undefined && !isGuard(tokens) && !allowed(tokens)) {
    return statementError(statement, "is not allowed in a migration");
  }
  return Effect.void;
};

const isExactly = (statement: Statement | undefined, keyword: string) =>
  statement?.tokens.length === 1 && wordAt(statement.tokens, 0) === keyword;

const numbered = ({ number, sql }: Statement): ScriptStatement => ({ number, sql });

/**
 * Splits a script into its statements with a scanner built on `skipDuckdbTrivia`. It recognizes
 * `'…'` strings and `"…"` and `` `…` `` names, each with doubled quotes. An unterminated token, a
 * nested or unclosed block comment, an `e'…'` string and a dollar quote are errors.
 */
export const splitScript = (
  source: string,
): Effect.Effect<readonly ScriptStatement[], DuckdbExecutionError> =>
  Effect.map(split(source), (statements) => statements.map(numbered));

/**
 * Checks a migration script before anything executes (Decision 3, steps 1 to 4) and returns its
 * body: the statements between the `BEGIN` and `COMMIT` envelope, which is recognized and never
 * executed because the driver owns the transaction.
 */
export const checkScript = (
  source: string,
): Effect.Effect<readonly ScriptStatement[], DuckdbExecutionError> =>
  Effect.gen(function* () {
    const statements = yield* split(source);
    if (!isExactly(statements[0], "begin")) {
      return yield* invalid("the script must start with exactly BEGIN", statements[0]?.number);
    }
    if (statements.length < 2 || !isExactly(statements.at(-1), "commit")) {
      return yield* invalid(
        "the script must end with exactly COMMIT",
        statements.length < 2 ? undefined : statements.at(-1)!.number,
      );
    }
    const inner = statements.slice(1, -1);
    for (const statement of inner) {
      yield* checkStatement(statement);
    }
    return inner.map(numbered);
  });
