// `COPY` (ADR 0075 Decision 8), as PostgreSQL 18's `CopyStmt`. The legacy options, `COPY BINARY`
// and `[USING] DELIMITERS` are the options PostgreSQL's grammar makes of them (planner decision C2).
// Only the refusals that leave no node are given here; the others are replay's (C3).
import { Effect } from "effect";

import { encodeError, parseError } from "@uncutsql/codec";
import type { Codec, Cursor, EncodeError, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  columnList,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  statementCodec,
  take,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword, operator, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { Preparable } from "./session-data.ts";
import {
  booleanOf,
  integerOf,
  takeBooleanOrString,
  takeNumber,
  textArgument,
  textOf,
} from "./utility-options.ts";
import type { Argument } from "./utility-options.ts";

/** Where `COPY` reads from or writes to. `client` is `STDIN` or `STDOUT`. */
export type CopyEndpoint =
  | { readonly kind: "client" }
  | { readonly kind: "file"; readonly path: string }
  | { readonly command: string; readonly kind: "program" };

/** The columns a `FORCE_*` option names. */
export type CopyColumns = readonly string[] | "*";

/** The options of `COPY`, each present exactly when written. */
export interface CopyOptions {
  readonly default?: string;
  readonly delimiter?: string;
  readonly encoding?: string;
  readonly escape?: string;
  readonly forceNotNull?: CopyColumns;
  readonly forceNull?: CopyColumns;
  readonly forceQuote?: CopyColumns;
  readonly format?: "binary" | "csv" | "text";
  readonly freeze?: boolean;
  readonly header?: boolean | "match";
  readonly logVerbosity?: "default" | "silent" | "verbose";
  readonly null?: string;
  readonly onError?: "ignore" | "stop";
  readonly quote?: string;
  /** A positive `bigint`, as its decimal digits. */
  readonly rejectLimit?: string;
}

/** `COPY table [(column, …)] FROM source [WITH (option, …)] [WHERE condition]`. */
export interface CopyFrom extends QualifiedName {
  readonly _tag: "CopyFrom";
  readonly columns?: readonly string[];
  readonly from: CopyEndpoint;
  readonly options?: CopyOptions;
  readonly where?: Expression;
}

/** `COPY { table [(column, …)] | (query) } TO target [WITH (option, …)]`: `name` or `query`. */
export interface CopyTo {
  readonly _tag: "CopyTo";
  readonly columns?: readonly string[];
  readonly name?: string;
  readonly options?: CopyOptions;
  readonly query?: Preparable;
  readonly schema?: string;
  readonly to: CopyEndpoint;
}

export type CopyStatement = CopyFrom | CopyTo;

type OptionKind =
  | "boolean"
  | "columns"
  | "format"
  | "header"
  | "logVerbosity"
  | "onError"
  | "rejectLimit"
  | "string";

/** PostgreSQL's name, the key and the kind of each option, in the order they are written. */
const optionList: readonly (readonly [string, keyof CopyOptions, OptionKind])[] = [
  ["format", "format", "format"],
  ["freeze", "freeze", "boolean"],
  ["delimiter", "delimiter", "string"],
  ["null", "null", "string"],
  ["default", "default", "string"],
  ["header", "header", "header"],
  ["quote", "quote", "string"],
  ["escape", "escape", "string"],
  ["force_quote", "forceQuote", "columns"],
  ["force_not_null", "forceNotNull", "columns"],
  ["force_null", "forceNull", "columns"],
  ["on_error", "onError", "onError"],
  ["reject_limit", "rejectLimit", "rejectLimit"],
  ["encoding", "encoding", "string"],
  ["log_verbosity", "logVerbosity", "logVerbosity"],
];
const optionsByName = new Map(optionList.map(([name, key, kind]) => [name, { key, kind }]));

const formats = ["text", "csv", "binary"];
const errorActions = ["stop", "ignore"];
const verbosities = ["silent", "default", "verbose"];
const int8Max = 9223372036854775807n;

const words = {
  as: keyword("AS"),
  binary: keyword("BINARY"),
  copy: keyword("COPY"),
  csv: keyword("CSV"),
  default: keyword("DEFAULT"),
  delimiter: keyword("DELIMITER"),
  delimiters: keyword("DELIMITERS"),
  encoding: keyword("ENCODING"),
  escape: keyword("ESCAPE"),
  forceNotNull: phrase("FORCE NOT NULL"),
  forceNull: phrase("FORCE NULL"),
  forceQuote: phrase("FORCE QUOTE"),
  freeze: keyword("FREEZE"),
  from: keyword("FROM"),
  header: keyword("HEADER"),
  null: keyword("NULL"),
  program: keyword("PROGRAM"),
  quote: keyword("QUOTE"),
  stdin: keyword("STDIN"),
  stdout: keyword("STDOUT"),
  to: keyword("TO"),
  using: keyword("USING"),
  where: keyword("WHERE"),
  with: keyword("WITH"),
};
const star = operator("*");

/** One option as written; `at` is where it starts. */
interface Written {
  readonly argument?: Argument | undefined;
  readonly at: Cursor;
  readonly name: string;
}

/** PostgreSQL's `copy_generic_opt_arg`, which may be empty. */
const takeArgument = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<Argument | undefined, ParseError> =>
  Effect.gen(function* () {
    if ((yield* take(state, openParen)) !== undefined) {
      const items: string[] = [];
      do {
        const item = yield* takeBooleanOrString(names, state);
        if (item === undefined) {
          return yield* rejectAt(state.cursor, "a name or a string");
        }
        items.push(item);
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
      return { items, kind: "list" };
    }
    if ((yield* take(state, star)) !== undefined) {
      return { kind: "star" };
    }
    if ((yield* take(state, words.default)) !== undefined) {
      return textArgument("default");
    }
    const text = yield* takeBooleanOrString(names, state);
    return text === undefined ? yield* takeNumber(state) : textArgument(text);
  });

/** `(name [argument], …)`. */
const readOptionList = (names: PostgresNames, state: Reader, written: Written[]) =>
  Effect.gen(function* () {
    do {
      const at = state.cursor;
      const name = yield* need(state, names.columnLabel);
      written.push({ argument: yield* takeArgument(names, state), at, name });
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
  });

/** The options of PostgreSQL's `copy_opt_item` that are a word and a string. */
const legacyStrings = [
  [words.delimiter, "delimiter", true],
  [words.null, "null", true],
  [words.quote, "quote", true],
  [words.escape, "escape", true],
  [words.encoding, "encoding", false],
] as const;

/** Those that are one word. */
const legacyFlags = [
  [words.binary, "format", textArgument("binary")],
  [words.csv, "format", textArgument("csv")],
  [words.freeze, "freeze", textArgument("true")],
  [words.header, "header", textArgument("true")],
] as const;

const legacyColumns = [
  [words.forceQuote, "force_quote"],
  [words.forceNotNull, "force_not_null"],
  [words.forceNull, "force_null"],
] as const;

/** One legacy option, or `false` when none starts here. */
const takeLegacyOption = (names: PostgresNames, state: Reader, written: Written[]) =>
  Effect.gen(function* () {
    const at = state.cursor;
    for (const [codec, name, argument] of legacyFlags) {
      if ((yield* take(state, codec)) !== undefined) {
        written.push({ argument, at, name });
        return true;
      }
    }
    for (const [codec, name, takesAs] of legacyStrings) {
      if ((yield* take(state, codec)) !== undefined) {
        if (takesAs) {
          yield* take(state, words.as);
        }
        written.push({ argument: textArgument(yield* need(state, stringValue)), at, name });
        return true;
      }
    }
    for (const [codec, name] of legacyColumns) {
      if ((yield* take(state, codec)) === undefined) {
        continue;
      }
      if ((yield* take(state, star)) !== undefined) {
        written.push({ argument: { kind: "star" }, at, name });
        return true;
      }
      const items: string[] = [];
      do {
        items.push(yield* need(state, names.columnId));
      } while ((yield* take(state, comma)) !== undefined);
      written.push({ argument: { items, kind: "list" }, at, name });
      return true;
    }
    return false;
  });

/** A rejection with PostgreSQL's message. */
type Refused = { readonly refused: string };

const refused = (message: string): Refused => ({ refused: message });

const spaces = "[ \\t\\n\\v\\f\\r]*";
const int8Text = new RegExp(`^${spaces}([+-]?)([0-9a-zA-Z_]+)${spaces}$`);

/** `defGetInt64` and the check of `REJECT_LIMIT`. */
const rejectLimitOf = (argument: Argument | undefined): string | Refused => {
  let value: bigint;
  if (argument?.kind === "integer") {
    value = BigInt(argument.value);
  } else if (argument?.kind === "float" || argument?.kind === "string") {
    const [, sign, digits] = int8Text.exec(argument.text) ?? [];
    const magnitude = digits === undefined ? undefined : integerOf(digits);
    if (magnitude === undefined) {
      return refused(`invalid input syntax for type bigint: "${argument.text}"`);
    }
    value = sign === "-" ? -magnitude : magnitude;
    if (value > int8Max || value < -int8Max - 1n) {
      return refused(`value "${argument.text}" is out of range for type bigint`);
    }
  } else {
    return refused("reject_limit requires a numeric value");
  }
  return value > 0n ? String(value) : refused(`REJECT_LIMIT (${value}) must be greater than zero`);
};

/** The value an option holds, or why it has none, in PostgreSQL's words. */
const valueOf = (
  { argument, name }: Written,
  kind: OptionKind,
  isFrom: boolean,
): boolean | string | CopyColumns | Refused => {
  if (kind === "columns") {
    return argument?.kind === "star"
      ? "*"
      : argument?.kind === "list"
        ? argument.items
        : refused(`argument to option "${name}" must be a list of column names`);
  }
  if (kind === "rejectLimit") {
    return rejectLimitOf(argument);
  }
  if (kind === "boolean") {
    return booleanOf(argument) ?? refused(`${name} requires a Boolean value`);
  }
  if (kind === "header") {
    if (argument !== undefined && argument.kind !== "integer") {
      if (textOf(argument).toLowerCase() === "match") {
        return "match";
      }
    }
    return booleanOf(argument) ?? refused(`${name} requires a Boolean value or "match"`);
  }
  if (argument === undefined) {
    return refused(`${name} requires a parameter`);
  }
  const text = textOf(argument);
  switch (kind) {
    case "format":
      return formats.includes(text) ? text : refused(`COPY format "${text}" not recognized`);
    case "onError": {
      const lower = text.toLowerCase();
      return errorActions.includes(lower)
        ? lower
        : refused(
            isFrom
              ? `COPY ON_ERROR "${text}" not recognized`
              : "COPY ON_ERROR cannot be used with COPY TO",
          );
    }
    case "logVerbosity": {
      const lower = text.toLowerCase();
      return verbosities.includes(lower)
        ? lower
        : refused(`COPY LOG_VERBOSITY "${text}" not recognized`);
    }
    default:
      return text;
  }
};

const isRefused = (value: unknown): value is Refused =>
  typeof value === "object" && value !== null && "refused" in value;

/** The record of the written options, checked in the order written, as `ProcessCopyOptions`. */
const optionsOf = (written: readonly Written[], isFrom: boolean) =>
  Effect.gen(function* () {
    const found: Partial<Record<keyof CopyOptions, unknown>> = {};
    for (const option of written) {
      const entry = optionsByName.get(option.name);
      if (entry === undefined) {
        return yield* rejectAt(option.at, `option "${option.name}" not recognized`);
      }
      const value = valueOf(option, entry.kind, isFrom);
      // `FORMAT` without its argument is refused before a repeated one.
      const early = entry.kind === "format" && option.argument === undefined;
      if (!early && Object.hasOwn(found, entry.key)) {
        return yield* rejectAt(option.at, "conflicting or redundant options");
      }
      if (isRefused(value)) {
        return yield* rejectAt(option.at, value.refused);
      }
      found[entry.key] = value;
    }
    return found as CopyOptions;
  });

/** `[PROGRAM] { 'file' | STDIN | STDOUT }`; PostgreSQL reads either word in both directions. */
const readEndpoint = (state: Reader) =>
  Effect.gen(function* () {
    const program = (yield* take(state, words.program)) !== undefined;
    const text = (yield* take(state, stringValue))?.value;
    if (text !== undefined) {
      const endpoint: CopyEndpoint = program
        ? { command: text, kind: "program" }
        : { kind: "file", path: text };
      return { endpoint, program };
    }
    if ((yield* take(state, words.stdin)) === undefined) {
      yield* need(state, words.stdout);
    }
    return { endpoint: { kind: "client" } as CopyEndpoint, program };
  });

interface CopyRules {
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  /** The `PreparableStmt` of `COPY (query) TO`. */
  readonly statement: Codec<Preparable>;
}

const decodeCopy = ({ expression, names, statement }: CopyRules, state: Reader, start: Cursor) =>
  Effect.gen(function* () {
    if ((yield* take(state, words.copy)) === undefined) {
      return yield* Effect.fail(parseError(start, "COPY"));
    }
    const written: Written[] = [];
    let source: { columns?: readonly string[]; query?: Preparable } & Partial<QualifiedName>;
    let isFrom = false;
    if ((yield* take(state, openParen)) !== undefined) {
      source = { query: yield* need(state, statement) };
      yield* need(state, closeParen);
      if (yield* peek(state, words.from)) {
        return yield* rejectAt(state.cursor, 'syntax error at or near "FROM"');
      }
      yield* need(state, words.to);
    } else {
      const at = state.cursor;
      if ((yield* take(state, words.binary)) !== undefined) {
        written.push({ argument: textArgument("binary"), at, name: "format" });
      }
      const table = yield* decodeQualifiedName(names, state);
      const columns = (yield* peek(state, openParen))
        ? yield* need(state, columnList(names))
        : undefined;
      source = { ...table, ...(columns === undefined ? {} : { columns }) };
      isFrom = (yield* take(state, words.from)) !== undefined;
      if (!isFrom) {
        yield* need(state, words.to);
      }
    }
    const { endpoint, program } = yield* readEndpoint(state);
    if (source.query === undefined) {
      const at = state.cursor;
      const using = (yield* take(state, words.using)) !== undefined;
      if (
        using
          ? (yield* need(state, words.delimiters), true)
          : (yield* take(state, words.delimiters)) !== undefined
      ) {
        written.push({
          argument: textArgument(yield* need(state, stringValue)),
          at,
          name: "delimiter",
        });
      }
    }
    yield* take(state, words.with);
    if ((yield* take(state, openParen)) !== undefined) {
      yield* readOptionList(names, state, written);
    } else {
      while (yield* takeLegacyOption(names, state, written)) {
        // Each option is read by the call.
      }
    }
    const where =
      source.query === undefined && (yield* take(state, words.where)) !== undefined
        ? yield* need(state, expression)
        : undefined;
    if (program && endpoint.kind === "client") {
      return yield* rejectAt(start, "STDIN/STDOUT not allowed with PROGRAM");
    }
    if (!isFrom && where !== undefined) {
      return yield* rejectAt(start, "WHERE clause not allowed with COPY TO");
    }
    const options = written.length === 0 ? {} : { options: yield* optionsOf(written, isFrom) };
    return isFrom
      ? ({
          _tag: "CopyFrom",
          ...(source as QualifiedName),
          from: endpoint,
          ...options,
          ...(where === undefined ? {} : { where }),
        } satisfies CopyFrom)
      : ({ _tag: "CopyTo", ...source, to: endpoint, ...options } satisfies CopyTo);
  });

const encodeColumns = (names: PostgresNames, columns: CopyColumns) =>
  Effect.gen(function* () {
    if (columns === "*") {
      return "*";
    }
    const parts: string[] = [];
    for (const column of yield* nonEmpty(columns, "column")) {
      // Only a string writes an empty name.
      parts.push(column === "" ? "''" : yield* names.columnId.encode(column));
    }
    return `(${parts.join(", ")})`;
  });

const oneOf = (allowed: readonly string[], value: unknown, name: string) =>
  typeof value === "string" && allowed.includes(value)
    ? Effect.succeed(value)
    : encodeError(`${String(value)} is no value of ${name}`);

const encodeOption = (
  names: PostgresNames,
  name: string,
  kind: OptionKind,
  value: unknown,
): Effect.Effect<string, EncodeError> => {
  switch (kind) {
    case "boolean":
    case "header":
      return typeof value === "boolean" || (kind === "header" && value === "match")
        ? Effect.succeed(String(value))
        : encodeError(`${String(value)} is no value of ${name}`);
    case "columns":
      return encodeColumns(names, value as CopyColumns);
    case "format":
      return oneOf(formats, value, name);
    case "onError":
      return oneOf(errorActions, value, name);
    case "logVerbosity":
      return oneOf(verbosities, value, name);
    case "rejectLimit":
      return typeof value === "string" && /^[1-9]\d*$/.test(value) && BigInt(value) <= int8Max
        ? Effect.succeed(value)
        : encodeError(`${String(value)} is no value of ${name}`);
    case "string":
      return stringValue.encode(value as string);
  }
};

/** ` WITH (option value, …)`, or nothing. */
const encodeOptions = (names: PostgresNames, options: CopyOptions | undefined) =>
  Effect.gen(function* () {
    if (options === undefined) {
      return "";
    }
    const unknown = Object.keys(options).find(
      (key) => !optionList.some(([, known]) => known === key),
    );
    if (unknown !== undefined) {
      return yield* encodeError(`${unknown} is no option of COPY`);
    }
    const parts: string[] = [];
    for (const [name, key, kind] of optionList) {
      const value = options[key];
      if (value !== undefined) {
        const written = yield* encodeOption(names, name, kind, value);
        parts.push(`${name.toUpperCase()} ${written}`);
      }
    }
    return ` WITH (${(yield* nonEmpty(parts, "option")).join(", ")})`;
  });

const encodeEndpoint = (endpoint: CopyEndpoint, client: "STDIN" | "STDOUT") =>
  endpoint.kind === "client"
    ? Effect.succeed(client)
    : endpoint.kind === "file"
      ? stringValue.encode(endpoint.path)
      : Effect.map(stringValue.encode(endpoint.command), (command) => `PROGRAM ${command}`);

const encodeTable = (
  names: PostgresNames,
  table: QualifiedName,
  columns: readonly string[] | undefined,
) =>
  Effect.gen(function* () {
    const name = yield* encodeQualifiedName(names, table);
    return columns === undefined ? name : `${name} ${yield* columnList(names).encode(columns)}`;
  });

const encodeCopy = ({ expression, names, statement }: CopyRules, value: CopyStatement) =>
  Effect.gen(function* () {
    const options = yield* encodeOptions(names, value.options);
    if (value._tag === "CopyFrom") {
      const table = yield* encodeTable(names, value, value.columns);
      const source = yield* encodeEndpoint(value.from, "STDIN");
      const where =
        value.where === undefined ? "" : ` WHERE ${yield* expression.encode(value.where)}`;
      return `COPY ${table} FROM ${source}${options}${where}`;
    }
    const { columns, name, query, schema } = value;
    let source: string;
    if (query === undefined && name !== undefined) {
      source = yield* encodeTable(
        names,
        { name, ...(schema === undefined ? {} : { schema }) },
        columns,
      );
    } else if (
      query !== undefined &&
      name === undefined &&
      schema === undefined &&
      columns === undefined
    ) {
      source = `(${yield* statement.encode(query)})`;
    } else {
      return yield* encodeError("COPY TO takes a table or a query");
    }
    return `COPY ${source} TO ${yield* encodeEndpoint(value.to, "STDOUT")}${options}`;
  });

export const copyRule = (rules: CopyRules): Codec<CopyStatement> =>
  statementCodec<CopyStatement>(
    (state, start) => decodeCopy(rules, state, start),
    (value) => encodeCopy(rules, value),
  );
