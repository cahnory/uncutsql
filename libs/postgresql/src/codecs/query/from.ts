import { Effect, Result } from "effect";

import { encodeError, lazy, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  decodeQualifiedName,
  decodeRelationExpr,
  dot,
  encodeQualifiedName,
  finish,
  need,
  nonEmpty,
  openParen,
  peek,
  phrase,
  reader,
  take,
  unsupported,
  wrapped,
} from "../create-table/clauses.ts";
import type { Reader } from "../create-table/clauses.ts";
import { rejectAt } from "../expression/members.ts";
import type { Expression, FunctionCall } from "../expression/types.ts";
import { keyword } from "../lexical.ts";
import type { PostgresNames } from "../lexical.ts";
import type { TypeName } from "../type-name.ts";
import { jsonTableRule, startsJsonTable } from "./json-table.ts";
import type {
  DerivedTable,
  FromItem,
  FunctionColumnDefinition,
  Join,
  JoinKind,
  JsonTable,
  Query,
  TableExpression,
  TableFunction,
  TableFunctionCall,
  TableReference,
  TableSample,
  XmlTable,
} from "./types.ts";
import { startsXmlTable, xmlTableRule } from "./xml-table.ts";

/** The codecs FROM is built from. */
export interface FromRules {
  /** The restricted expression (`b_expr`) of `XMLTABLE` options. */
  readonly bExpression: Codec<Expression>;
  /** The expression of `ON`, `TABLESAMPLE` and the calls of table functions. */
  readonly expression: Codec<Expression>;
  readonly names: PostgresNames;
  /** The expression of the path and document of `XMLTABLE` (`c_expr`). */
  readonly primary: Codec<Expression>;
  /** The query of a derived table. It holds this FROM, so it is read lazily. */
  readonly query: () => Codec<Query>;
  /** The types of column definition lists. */
  readonly typeName: Codec<TypeName>;
}

/** The name a table function goes by: its alias, else its first function's name. */
export const functionItemName = (item: JsonTable | TableFunction | XmlTable): string =>
  item.alias ??
  (item._tag === "JsonTable"
    ? "json_table"
    : item._tag === "XmlTable"
      ? "xmltable"
      : item.functions[0]!.call.name);

const words = {
  as: keyword("AS"),
  formatJson: phrase("FORMAT JSON"),
  join: keyword("JOIN"),
  lateral: keyword("LATERAL"),
  natural: keyword("NATURAL"),
  on: keyword("ON"),
  only: keyword("ONLY"),
  ordinality: phrase("WITH ORDINALITY"),
  outer: keyword("OUTER"),
  repeatable: keyword("REPEATABLE"),
  rows: keyword("ROWS"),
  rowsFrom: phrase("ROWS FROM"),
  tablesample: keyword("TABLESAMPLE"),
  using: keyword("USING"),
};

/** The starts of a query, which make `( … )` in FROM a derived table. */
const queryStarts: readonly Codec<void>[] = [
  keyword("SELECT"),
  keyword("VALUES"),
  keyword("WITH"),
  keyword("TABLE"),
];

/** What follows a join head: nothing, `JOIN`, or `[OUTER] JOIN`. */
type JoinRest = "join" | "none" | "outer join";

/** The join heads, in the order they are tried. */
const joinHeads: readonly (readonly [Codec<void>, JoinKind, JoinRest])[] = [
  [phrase("CROSS JOIN"), "CROSS", "none"],
  [keyword("JOIN"), "INNER", "none"],
  [keyword("INNER"), "INNER", "join"],
  [keyword("LEFT"), "LEFT", "outer join"],
  [keyword("RIGHT"), "RIGHT", "outer join"],
  [keyword("FULL"), "FULL", "outer join"],
];

const joinText: Readonly<Record<JoinKind, string>> = {
  CROSS: "CROSS JOIN",
  FULL: "FULL JOIN",
  INNER: "JOIN",
  LEFT: "LEFT JOIN",
  RIGHT: "RIGHT JOIN",
};

/** `( column [, …] )`: the columns of `USING` and of an alias. */
const decodeNameList = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<readonly string[], ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const columns: string[] = [];
    do {
      columns.push(yield* need(state, names.columnId));
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return columns;
  });

const encodeNameList = (
  names: PostgresNames,
  columns: readonly string[],
  what: string,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const printed: string[] = [];
    for (const column of yield* nonEmpty(columns, what)) {
      printed.push(yield* names.columnId.encode(column));
    }
    return `(${printed.join(", ")})`;
  });

interface Alias {
  readonly alias?: string;
  readonly columnAliases?: readonly string[];
}

/** `[[AS] alias [(column [, …])]]`, PostgreSQL's `alias_clause`. */
const decodeAlias = (names: PostgresNames, state: Reader): Effect.Effect<Alias, ParseError> =>
  Effect.gen(function* () {
    const alias =
      (yield* take(state, words.as)) !== undefined
        ? yield* need(state, names.columnId)
        : // `FORMAT JSON` ends the query of `JSON_ARRAY(query FORMAT JSON)`: it is no alias.
          (yield* peek(state, words.formatJson))
          ? undefined
          : (yield* take(state, names.columnId))?.value;
    if (alias === undefined) {
      return {};
    }
    return (yield* peek(state, openParen))
      ? { alias, columnAliases: yield* decodeNameList(names, state) }
      : { alias };
  });

const encodeAlias = (
  names: PostgresNames,
  { alias, columnAliases }: Alias,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    if (alias === undefined) {
      return columnAliases === undefined ? "" : yield* encodeError("Column aliases need an alias");
    }
    const columns =
      columnAliases === undefined
        ? ""
        : ` ${yield* encodeNameList(names, columnAliases, "column alias")}`;
    return ` AS ${yield* names.columnId.encode(alias)}${columns}`;
  });

/** `method (argument [, …]) [REPEATABLE (seed)]` after `TABLESAMPLE`. */
const decodeSample = (
  { expression, names }: Pick<FromRules, "expression" | "names">,
  state: Reader,
): Effect.Effect<TableSample, ParseError> =>
  Effect.gen(function* () {
    const method = yield* decodeQualifiedName(names, state);
    yield* need(state, openParen);
    const values: Expression[] = [];
    do {
      values.push(yield* need(state, expression));
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    let repeatable: Expression | undefined;
    if ((yield* take(state, words.repeatable)) !== undefined) {
      yield* need(state, openParen);
      repeatable = yield* need(state, expression);
      yield* need(state, closeParen);
    }
    return {
      arguments: values,
      method: method.name,
      ...(repeatable === undefined ? {} : { repeatable }),
      ...(method.schema === undefined ? {} : { schema: method.schema }),
    };
  });

const encodeSample = (
  { expression, names }: Pick<FromRules, "expression" | "names">,
  { arguments: values, method, repeatable, schema }: TableSample,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const name = yield* encodeQualifiedName(
      names,
      schema === undefined ? { name: method } : { name: method, schema },
    );
    const printed: string[] = [];
    for (const value of yield* nonEmpty(values, "TABLESAMPLE argument")) {
      printed.push(yield* expression.encode(value));
    }
    const seed =
      repeatable === undefined ? "" : ` REPEATABLE (${yield* expression.encode(repeatable)})`;
    return ` TABLESAMPLE ${name} (${printed.join(", ")})${seed}`;
  });

/** `(name type [, …])`: a column definition list. */
const decodeDefinitions = (
  { names, typeName }: Pick<FromRules, "names" | "typeName">,
  state: Reader,
): Effect.Effect<readonly FunctionColumnDefinition[], ParseError> =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    const definitions: FunctionColumnDefinition[] = [];
    do {
      const name = yield* need(state, names.columnId);
      definitions.push({ name, type: yield* need(state, typeName) });
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return definitions;
  });

const encodeDefinitions = (
  { names, typeName }: Pick<FromRules, "names" | "typeName">,
  definitions: readonly FunctionColumnDefinition[],
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const printed: string[] = [];
    for (const { name, type } of yield* nonEmpty(definitions, "column definition")) {
      printed.push(`${yield* names.columnId.encode(name)} ${yield* typeName.encode(type)}`);
    }
    return `(${printed.join(", ")})`;
  });

interface FunctionAlias extends Alias {
  readonly definitions?: readonly FunctionColumnDefinition[];
}

/** PostgreSQL's `func_alias_clause`: an `alias_clause`, or `[AS [alias]] (name type, …)`. */
const decodeFunctionAlias = (
  rules: Pick<FromRules, "names" | "typeName">,
  state: Reader,
): Effect.Effect<FunctionAlias, ParseError> =>
  Effect.gen(function* () {
    const { names } = rules;
    const as = (yield* take(state, words.as)) !== undefined;
    if (as && (yield* peek(state, openParen))) {
      return { definitions: yield* decodeDefinitions(rules, state) };
    }
    const alias = as
      ? yield* need(state, names.columnId)
      : (yield* take(state, names.columnId))?.value;
    if (alias === undefined) {
      return {};
    }
    if (!(yield* peek(state, openParen))) {
      return { alias };
    }
    // A name alone is a column alias; a name before a type starts a definition list.
    const probe = reader(state.cursor);
    yield* take(probe, openParen);
    yield* take(probe, names.columnId);
    return (yield* peek(probe, comma)) || (yield* peek(probe, closeParen))
      ? { alias, columnAliases: yield* decodeNameList(names, state) }
      : { alias, definitions: yield* decodeDefinitions(rules, state) };
  });

/** A function call of FROM: the call expression, and nothing built on it. */
const decodeCall = (
  expression: Codec<Expression>,
  state: Reader,
): Effect.Effect<FunctionCall, ParseError> =>
  Effect.gen(function* () {
    const start = state.cursor;
    const call = yield* need(state, expression);
    return call._tag === "FunctionCall"
      ? call
      : yield* rejectAt(start, unsupported("this expression as a table function"));
  });

/** `ROWS FROM (…)` or a call, with `WITH ORDINALITY` and the alias, after any `LATERAL`. */
const decodeTableFunction = (
  rules: Pick<FromRules, "expression" | "names" | "typeName">,
  state: Reader,
  lateral: boolean,
): Effect.Effect<TableFunction, ParseError> =>
  Effect.gen(function* () {
    const rowsFrom = (yield* take(state, words.rowsFrom)) !== undefined;
    const functions: TableFunctionCall[] = [];
    if (rowsFrom) {
      yield* need(state, openParen);
      do {
        const call = yield* decodeCall(rules.expression, state);
        functions.push(
          (yield* take(state, words.as)) === undefined
            ? { call }
            : { call, definitions: yield* decodeDefinitions(rules, state) },
        );
      } while ((yield* take(state, comma)) !== undefined);
      yield* need(state, closeParen);
    } else {
      functions.push({ call: yield* decodeCall(rules.expression, state) });
    }
    const ordinality = (yield* take(state, words.ordinality)) !== undefined;
    const at = state.cursor;
    const { definitions, ...alias } = yield* decodeFunctionAlias(rules, state);
    if (definitions !== undefined) {
      // One list after `ROWS FROM (f(…))` is the list of its only function.
      const [first] = functions;
      const { name, schema } = first!.call;
      const refusal =
        functions.length > 1
          ? "ROWS FROM() with multiple functions cannot have a column definition list"
          : name === "unnest" &&
              (schema === undefined || schema === "pg_catalog") &&
              first!.call.arguments.length > 1
            ? "UNNEST() with multiple arguments cannot have a column definition list"
            : ordinality
              ? "WITH ORDINALITY cannot be used with a column definition list"
              : first!.definitions !== undefined
                ? "multiple column definition lists are not allowed for the same function"
                : undefined;
      if (refusal !== undefined) {
        return yield* rejectAt(at, refusal);
      }
      functions[0] = { call: first!.call, definitions };
    }
    return {
      _tag: "TableFunction",
      ...alias,
      functions,
      ...(lateral ? { lateral: true as const } : {}),
      ...(ordinality ? { ordinality: true as const } : {}),
      ...(rowsFrom ? { rowsFrom: true as const } : {}),
    };
  });

const encodeTableFunction = (
  rules: Pick<FromRules, "expression" | "names" | "typeName">,
  value: TableFunction,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const { expression, names } = rules;
    const functions = yield* nonEmpty(value.functions, "table function");
    const rowsFrom = value.rowsFrom === true;
    const printed: string[] = [];
    for (const { call, definitions } of functions) {
      if (call._tag !== "FunctionCall") {
        return yield* encodeError("A table function needs a function call");
      }
      const list =
        rowsFrom && definitions !== undefined
          ? ` AS ${yield* encodeDefinitions(rules, definitions)}`
          : "";
      printed.push(`${yield* expression.encode(call)}${list}`);
    }
    const lateral = value.lateral === true ? "LATERAL " : "";
    const ordinality = value.ordinality === true ? " WITH ORDINALITY" : "";
    if (rowsFrom) {
      const alias = yield* encodeAlias(names, value);
      return `${lateral}ROWS FROM (${printed.join(", ")})${ordinality}${alias}`;
    }
    if (functions.length > 1) {
      return yield* encodeError("Several functions need ROWS FROM");
    }
    const head = `${lateral}${printed[0]!}`;
    const { definitions } = functions[0]!;
    if (definitions === undefined) {
      return `${head}${ordinality}${yield* encodeAlias(names, value)}`;
    }
    if (value.ordinality === true || value.columnAliases !== undefined) {
      return yield* encodeError("A column definition list excludes ordinality and column aliases");
    }
    const alias = value.alias === undefined ? "" : ` ${yield* names.columnId.encode(value.alias)}`;
    return `${head} AS${alias} ${yield* encodeDefinitions(rules, definitions)}`;
  });

/**
 * Builds `[ONLY] [schema.]table [*] [[AS] alias [(column, …)]] [TABLESAMPLE …]`, also `ONLY (name)`.
 * An alias is a `ColId`, as PostgreSQL's `alias_clause`, so join key words never read as aliases.
 * A function call, and anything else that is not a name, fails uncommitted.
 */
export const tableReferenceRule = (
  rules: Pick<FromRules, "expression" | "names">,
): Codec<TableReference> => {
  const { names } = rules;
  return located(
    "TableReference",
    make<TableReference>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (!(yield* peek(state, words.only)) && !(yield* peek(state, names.columnId))) {
            return yield* Effect.fail(parseError(cursor, "a table name"));
          }
          const { only, value: target } = yield* decodeRelationExpr(
            state,
            decodeQualifiedName(names, state),
          );
          if (yield* peek(state, openParen)) {
            return only
              ? yield* rejectAt(state.cursor, "a table name without arguments")
              : yield* Effect.fail(parseError(cursor, "a table name"));
          }
          const alias = yield* decodeAlias(names, state);
          const sample =
            (yield* take(state, words.tablesample)) === undefined
              ? undefined
              : yield* wrapped(state, "TableSample", decodeSample(rules, state));
          return finish(state, {
            _tag: "TableReference" as const,
            ...alias,
            ...(only ? { only: true as const } : {}),
            ...(sample === undefined ? {} : { sample }),
            ...(target.schema === undefined ? {} : { schema: target.schema }),
            table: target.name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value !== "object" || value === null || value._tag !== "TableReference") {
            return yield* encodeError("Expected a table reference");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.table }
              : { name: value.table, schema: value.schema },
          );
          const only = value.only ? "ONLY " : "";
          const sample = value.sample === undefined ? "" : yield* encodeSample(rules, value.sample);
          return `${only}${target}${yield* encodeAlias(names, value)}${sample}`;
        }),
    }),
  );
};

/** The join kind at the reader, with its `[OUTER] JOIN`; `undefined` when no join starts. */
const decodeJoinKind = (state: Reader): Effect.Effect<JoinKind | undefined, ParseError> =>
  Effect.gen(function* () {
    for (const [codec, kind, rest] of joinHeads) {
      if ((yield* take(state, codec)) === undefined) {
        continue;
      }
      if (rest === "outer join") {
        yield* take(state, words.outer);
      }
      if (rest !== "none") {
        yield* need(state, words.join);
      }
      return kind;
    }
    return undefined;
  });

/**
 * Builds the FROM clause: table expressions separated by commas, each a table, a derived table or
 * a parenthesized join followed by joins, read left associatively. `( join )` nests to any depth;
 * without an alias it keeps no node of its own, and it must hold a join, as PostgreSQL's
 * `joined_table`. `ON` reads the full expression. A comma binds looser than `JOIN`.
 */
export const fromItemRule = (
  rules: FromRules,
  table: Codec<TableReference>,
  /** `single` reads one table expression and stops at a comma. */
  { single = false }: { readonly single?: boolean } = {},
): Codec<FromItem> => {
  const { expression, names } = rules;
  const query = lazy(rules.query);
  const jsonTable = jsonTableRule(rules);
  const xmlTable = xmlTableRule(rules);

  /** `[LATERAL] XMLTABLE(…) [alias]`, from the word. */
  const decodeXmlTable = (state: Reader, lateral: boolean) =>
    Effect.gen(function* () {
      const body = yield* xmlTable.decode(state);
      const found: XmlTable = {
        _tag: "XmlTable",
        ...(yield* decodeAlias(names, state)),
        ...body,
        ...(lateral ? { lateral: true as const } : {}),
      };
      return found;
    });

  const encodeXmlTable = (value: XmlTable): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const lateral = value.lateral === true ? "LATERAL " : "";
      return `${lateral}${yield* xmlTable.encode(value)}${yield* encodeAlias(names, value)}`;
    });

  /** `[LATERAL] JSON_TABLE(…) [alias]`, from the word. */
  const decodeJsonTable = (state: Reader, lateral: boolean) =>
    Effect.gen(function* () {
      const body = yield* jsonTable.decode(state);
      const found: JsonTable = {
        _tag: "JsonTable",
        ...(yield* decodeAlias(names, state)),
        ...body,
        ...(lateral ? { lateral: true as const } : {}),
      };
      return found;
    });

  const encodeJsonTable = (value: JsonTable): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const lateral = value.lateral === true ? "LATERAL " : "";
      return `${lateral}${yield* jsonTable.encode(value)}${yield* encodeAlias(names, value)}`;
    });

  /** `[LATERAL] (query) [alias]`, from its parenthesis. */
  const decodeDerived = (state: Reader, lateral: boolean) =>
    Effect.gen(function* () {
      yield* need(state, openParen);
      const found = yield* need(state, query);
      yield* need(state, closeParen);
      const alias = yield* decodeAlias(names, state);
      const derived: DerivedTable = {
        _tag: "DerivedTable",
        ...alias,
        ...(lateral ? { lateral: true as const } : {}),
        query: found,
      };
      return derived;
    });

  /**
   * The derived table at a `(`, or `undefined` when the parentheses hold a join. Several `(` before
   * a query word may be either: a derived table exactly when a query fills the outer ones.
   */
  const takeDerived = (state: Reader): Effect.Effect<DerivedTable | undefined, ParseError> =>
    Effect.gen(function* () {
      const probe = reader(state.cursor);
      let depth = 0;
      while ((yield* take(probe, openParen)) !== undefined) {
        depth += 1;
      }
      let starts = false;
      for (const codec of queryStarts) {
        starts ||= yield* peek(probe, codec);
      }
      if (!starts) {
        return undefined;
      }
      const attempt = reader(state.cursor);
      const found = yield* Effect.result(
        wrapped(attempt, "DerivedTable", decodeDerived(attempt, false)),
      );
      if (Result.isFailure(found)) {
        return depth === 1 ? yield* Effect.fail(found.failure) : undefined;
      }
      state.cursor = attempt.cursor;
      state.nodes.push(...attempt.nodes);
      return found.success;
    });

  const takeFunction = (state: Reader, lateral: boolean) =>
    wrapped(state, "TableFunction", decodeTableFunction(rules, state, lateral));

  /** Whether `ROWS FROM (` starts here; `rows` alone is a table name. */
  const startsRowsFrom = (state: Reader): Effect.Effect<boolean, ParseError> =>
    Effect.gen(function* () {
      if (!(yield* peek(state, words.rows))) {
        return false;
      }
      const probe = reader(state.cursor);
      return (yield* take(probe, words.rowsFrom)) !== undefined && (yield* peek(probe, openParen));
    });

  /** Whether `[schema.]name (` starts here. */
  const startsCall = (state: Reader): Effect.Effect<boolean, ParseError> =>
    Effect.gen(function* () {
      const probe = reader(state.cursor);
      if (
        (yield* take(probe, names.columnId)) === undefined &&
        (yield* take(probe, names.typeFunctionName)) === undefined
      ) {
        return false;
      }
      if ((yield* take(probe, dot)) !== undefined) {
        yield* take(probe, names.columnLabel);
      }
      return yield* peek(probe, openParen);
    });

  const decodePrimary = (state: Reader): Effect.Effect<TableExpression, ParseError> =>
    Effect.gen(function* () {
      const lateral = (yield* take(state, words.lateral)) !== undefined;
      if (lateral && (yield* peek(state, openParen))) {
        return yield* wrapped(state, "DerivedTable", decodeDerived(state, true));
      }
      if (yield* startsRowsFrom(state)) {
        return yield* takeFunction(state, lateral);
      }
      if (yield* startsJsonTable(state)) {
        return yield* wrapped(state, "JsonTable", decodeJsonTable(state, lateral));
      }
      if (yield* startsXmlTable(state)) {
        return yield* wrapped(state, "XmlTable", decodeXmlTable(state, lateral));
      }
      const found = lateral ? undefined : yield* take(state, table);
      if (found !== undefined) {
        return found.value;
      }
      if (!(yield* peek(state, openParen))) {
        return (yield* startsCall(state))
          ? yield* takeFunction(state, lateral)
          : yield* rejectAt(state.cursor, lateral ? "a function call" : "a table name");
      }
      const derived = yield* takeDerived(state);
      if (derived !== undefined) {
        return derived;
      }
      yield* need(state, openParen);
      const inner = yield* decodeTree(state);
      // An aliased join is not a `joined_table`: parentheses alone cannot wrap it.
      if (inner._tag !== "Join" || inner.alias !== undefined) {
        return yield* rejectAt(state.cursor, "JOIN");
      }
      yield* need(state, closeParen);
      return { ...inner, ...(yield* decodeAlias(names, state)) };
    });

  const decodeTree = (state: Reader): Effect.Effect<TableExpression, ParseError> =>
    Effect.gen(function* () {
      let item = yield* decodePrimary(state);
      while (true) {
        const natural = (yield* take(state, words.natural)) !== undefined;
        const kind = yield* decodeJoinKind(state);
        if (kind === undefined || (natural && kind === "CROSS")) {
          return natural || kind !== undefined
            ? yield* rejectAt(state.cursor, "INNER, LEFT, RIGHT, FULL or JOIN")
            : item;
        }
        const right = yield* decodePrimary(state);
        const join = { _tag: "Join" as const, kind, left: item, right };
        if (natural) {
          item = { ...join, natural: true };
        } else if (kind === "CROSS") {
          item = join;
        } else if ((yield* take(state, words.on)) !== undefined) {
          item = { ...join, on: yield* need(state, expression) };
        } else if ((yield* take(state, words.using)) !== undefined) {
          const using = yield* decodeNameList(names, state);
          item =
            (yield* take(state, words.as)) === undefined
              ? { ...join, using }
              : { ...join, using, usingAlias: yield* need(state, names.columnId) };
        } else {
          return yield* rejectAt(state.cursor, "ON or USING");
        }
      }
    });

  /** A join without its own parentheses and alias. */
  const encodeJoin = (join: Join): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (!Object.hasOwn(joinText, join.kind)) {
        return yield* encodeError(`Unknown join kind ${String(join.kind)}`);
      }
      // Left associative: a join on the left needs no parentheses, a join on the right does.
      const left = yield* encodeExpression(join.left);
      const printed = yield* encodeExpression(join.right);
      const nested = join.right._tag === "Join" && join.right.alias === undefined;
      const right = nested ? `(${printed})` : printed;
      const natural = join.natural === true ? "NATURAL " : "";
      const head = `${left} ${natural}${joinText[join.kind]} ${right}`;
      const qualified = join.on !== undefined || join.using !== undefined;
      if (join.usingAlias !== undefined && join.using === undefined) {
        return yield* encodeError("A join alias of USING needs USING");
      }
      if (join.natural === true || join.kind === "CROSS") {
        return qualified || (join.natural === true && join.kind === "CROSS")
          ? yield* encodeError("A CROSS or NATURAL join has no ON or USING, and never both")
          : head;
      }
      if ((join.on === undefined) === (join.using === undefined)) {
        return yield* encodeError(`A ${join.kind} join needs exactly one of ON and USING`);
      }
      if (join.on !== undefined) {
        return `${head} ON ${yield* expression.encode(join.on)}`;
      }
      const using = yield* encodeNameList(names, join.using!, "USING column");
      const alias =
        join.usingAlias === undefined ? "" : ` AS ${yield* names.columnId.encode(join.usingAlias)}`;
      return `${head} USING ${using}${alias}`;
    });

  const encodeExpression = (value: TableExpression): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      if (typeof value !== "object" || value === null) {
        return yield* encodeError("A FROM item must be an object");
      }
      switch (value._tag) {
        case "JsonTable":
          return yield* encodeJsonTable(value);
        case "XmlTable":
          return yield* encodeXmlTable(value);
        case "TableFunction":
          return yield* encodeTableFunction(rules, value);
        case "DerivedTable": {
          const lateral = value.lateral === true ? "LATERAL " : "";
          const inner = yield* query.encode(value.query);
          return `${lateral}(${inner})${yield* encodeAlias(names, value)}`;
        }
        case "Join": {
          const join = yield* encodeJoin(value);
          return value.alias === undefined && value.columnAliases === undefined
            ? join
            : `(${join})${yield* encodeAlias(names, value)}`;
        }
        default:
          return yield* table.encode(value);
      }
    });

  return make<FromItem>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const state = reader(cursor);
        // Words only: peeking the table rule would read the first item twice.
        if (
          !(yield* peek(state, names.columnId)) &&
          !(yield* peek(state, names.typeFunctionName)) &&
          !(yield* peek(state, openParen)) &&
          !(yield* peek(state, words.only)) &&
          !(yield* startsJsonTable(state)) &&
          !(yield* startsXmlTable(state)) &&
          !(yield* peek(state, words.lateral))
        ) {
          return yield* Effect.fail(parseError(cursor, "a table name"));
        }
        const first = yield* decodeTree(state);
        const items = [first];
        while (!single && (yield* take(state, comma)) !== undefined) {
          items.push(yield* decodeTree(state));
        }
        return finish<FromItem>(state, items.length === 1 ? first : { _tag: "FromList", items });
      }),
    encode: (value) =>
      Effect.gen(function* () {
        if (typeof value !== "object" || value === null || value._tag !== "FromList") {
          return yield* encodeExpression(value as TableExpression);
        }
        if (single) {
          return yield* encodeError("Expected one FROM item, not a list");
        }
        if (value.items.length < 2) {
          return yield* encodeError("A FROM list needs at least two items");
        }
        const printed: string[] = [];
        for (const item of value.items) {
          printed.push(yield* encodeExpression(item));
        }
        return printed.join(", ");
      }),
  });
};
