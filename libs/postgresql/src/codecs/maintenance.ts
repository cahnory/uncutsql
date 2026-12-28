// `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX` and `CHECKPOINT` (ADR 0075 Decision 9), as PostgreSQL
// 18's `VacuumStmt`, `AnalyzeStmt`, `ClusterStmt`, `ReindexStmt` and `CheckPointStmt`. An option
// that no AST holds is refused here with the message of `ExecVacuum`, `cluster` or `ExecReindex`;
// ranges and combinations are replay's.
import { Effect } from "effect";

import { encodeError, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError } from "@uncutsql/codec";

import {
  columnList,
  comma,
  decodeQualifiedName,
  decodeRelationExpr,
  encodeQualifiedName,
  flag,
  isFlag,
  need,
  nonEmpty,
  openParen,
  peek,
  statementCodec,
  take,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import { keyword, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { booleanOf, readUtilityOptions, takeAnalyze, textOf } from "./utility-options.ts";
import type { Argument } from "./utility-options.ts";

/** The options of `VACUUM`. A written `false` is kept. */
export interface VacuumOptions {
  readonly analyze?: boolean;
  readonly bufferUsageLimit?: string;
  readonly disablePageSkipping?: boolean;
  readonly freeze?: boolean;
  readonly full?: boolean;
  readonly indexCleanup?: boolean | "AUTO";
  readonly onlyDatabaseStats?: boolean;
  readonly parallel?: number;
  readonly processMain?: boolean;
  readonly processToast?: boolean;
  readonly skipDatabaseStats?: boolean;
  readonly skipLocked?: boolean;
  readonly truncate?: boolean;
  readonly verbose?: boolean;
}

/** The options of `ANALYZE`. */
export interface AnalyzeOptions {
  readonly bufferUsageLimit?: string;
  readonly skipLocked?: boolean;
  readonly verbose?: boolean;
}

/** `[ONLY] [schema.]name [(column, …)]`; a written `*` is dropped. */
export interface VacuumTable extends QualifiedName {
  /** At least one column when present. */
  readonly columns?: readonly string[];
  readonly only?: true;
}

/** `VACUUM [(option, …)] [table, …]`. */
export interface Vacuum {
  readonly _tag: "Vacuum";
  readonly options?: VacuumOptions;
  /** At least one table when present. */
  readonly tables?: readonly VacuumTable[];
}

/** `ANALYZE [(option, …)] [table, …]`. */
export interface Analyze {
  readonly _tag: "Analyze";
  readonly options?: AnalyzeOptions;
  /** At least one table when present. */
  readonly tables?: readonly VacuumTable[];
}

/** `CLUSTER [(VERBOSE [boolean])] [[schema.]table [USING index]]`. */
export interface Cluster {
  readonly _tag: "Cluster";
  /** Only with a table. */
  readonly index?: string;
  readonly schema?: string;
  readonly table?: string;
  readonly verbose?: boolean;
}

export type ReindexKind = "DATABASE" | "INDEX" | "SCHEMA" | "SYSTEM" | "TABLE";

/** `REINDEX [(option, …)] kind [CONCURRENTLY] [name]`. */
export interface Reindex {
  readonly _tag: "Reindex";
  readonly concurrently?: boolean;
  readonly kind: ReindexKind;
  /** Absent only for `DATABASE` and `SYSTEM`. */
  readonly name?: string;
  /** Only for `INDEX` and `TABLE`. */
  readonly schema?: string;
  readonly tablespace?: string;
  readonly verbose?: boolean;
}

/** `CHECKPOINT`. */
export interface Checkpoint {
  readonly _tag: "Checkpoint";
}

type OptionKind = "boolean" | "indexCleanup" | "integer" | "string";

/** PostgreSQL's name, the key and the kind of each option, in the order they are written. */
type OptionTable = readonly (readonly [string, string, OptionKind])[];

const vacuumOptions: OptionTable = [
  ["full", "full", "boolean"],
  ["freeze", "freeze", "boolean"],
  ["verbose", "verbose", "boolean"],
  ["analyze", "analyze", "boolean"],
  ["disable_page_skipping", "disablePageSkipping", "boolean"],
  ["skip_locked", "skipLocked", "boolean"],
  ["index_cleanup", "indexCleanup", "indexCleanup"],
  ["process_main", "processMain", "boolean"],
  ["process_toast", "processToast", "boolean"],
  ["truncate", "truncate", "boolean"],
  ["parallel", "parallel", "integer"],
  ["skip_database_stats", "skipDatabaseStats", "boolean"],
  ["only_database_stats", "onlyDatabaseStats", "boolean"],
  ["buffer_usage_limit", "bufferUsageLimit", "string"],
];
const analyzeOptions: OptionTable = [
  ["verbose", "verbose", "boolean"],
  ["skip_locked", "skipLocked", "boolean"],
  ["buffer_usage_limit", "bufferUsageLimit", "string"],
];
const clusterOptions: OptionTable = [["verbose", "verbose", "boolean"]];
const reindexOptions: OptionTable = [
  ["verbose", "verbose", "boolean"],
  ["concurrently", "concurrently", "boolean"],
  ["tablespace", "tablespace", "string"],
];

const words = {
  checkpoint: keyword("CHECKPOINT"),
  cluster: keyword("CLUSTER"),
  concurrently: keyword("CONCURRENTLY"),
  freeze: keyword("FREEZE"),
  full: keyword("FULL"),
  on: keyword("ON"),
  only: keyword("ONLY"),
  reindex: keyword("REINDEX"),
  using: keyword("USING"),
  vacuum: keyword("VACUUM"),
  verbose: keyword("VERBOSE"),
};

const reindexKinds = (["INDEX", "TABLE", "SCHEMA", "DATABASE", "SYSTEM"] as const).map(
  (kind) => [kind, keyword(kind)] as const,
);

const int4Max = 2147483647;

/** The value an option holds, or why it has none, in PostgreSQL's words. */
const valueOf = (
  name: string,
  kind: OptionKind,
  argument: Argument | undefined,
): { readonly value: boolean | number | string } | { readonly refused: string } => {
  switch (kind) {
    case "boolean":
    case "indexCleanup": {
      if (
        kind === "indexCleanup" &&
        (argument === undefined || textOf(argument).toLowerCase() === "auto")
      ) {
        return { value: "AUTO" };
      }
      const value = booleanOf(argument);
      return value === undefined ? { refused: `${name} requires a Boolean value` } : { value };
    }
    case "integer":
      return argument === undefined
        ? { refused: `${name} option requires a value between 0 and 1024` }
        : argument.kind === "integer"
          ? { value: argument.value }
          : { refused: `${name} requires an integer value` };
    case "string":
      return argument === undefined
        ? { refused: `${name} requires a parameter` }
        : { value: textOf(argument) };
  }
};

const readOptions = <Options>(
  names: PostgresNames,
  state: Reader,
  table: OptionTable,
  statement: string,
) => readUtilityOptions<Options, OptionKind>(names, state, statement, table, valueOf);

/** One written option of the parenthesized form. */
const encodeOption = (
  name: string,
  kind: OptionKind,
  value: unknown,
): Effect.Effect<string, EncodeError> => {
  const written = name.toUpperCase();
  switch (kind) {
    case "boolean":
      return typeof value === "boolean"
        ? Effect.succeed(value ? written : `${written} false`)
        : encodeError(`${written} is a Boolean`);
    case "indexCleanup":
      return value === "AUTO" || typeof value === "boolean"
        ? Effect.succeed(`${written} ${String(value)}`)
        : encodeError(`${written} is AUTO or a Boolean`);
    case "integer":
      return Number.isInteger(value) && Math.abs(value as number) <= int4Max
        ? Effect.succeed(`${written} ${String(value)}`)
        : encodeError(`${written} is an integer of 32 bits`);
    case "string":
      return typeof value === "string"
        ? Effect.map(stringValue.encode(value), (text) => `${written} ${text}`)
        : encodeError(`${written} is a string`);
  }
};

/** The options of `values` in the order of `table`, without parentheses. */
const encodeOptions = (
  table: OptionTable,
  values: object,
): Effect.Effect<readonly string[], EncodeError> =>
  Effect.gen(function* () {
    const record = values as Readonly<Record<string, unknown>>;
    const unknown = Object.keys(record).find((key) => !table.some(([, known]) => known === key));
    if (unknown !== undefined) {
      return yield* encodeError(`${unknown} is not an option of the statement`);
    }
    const parts: string[] = [];
    for (const [name, key, kind] of table) {
      if (record[key] !== undefined) {
        parts.push(yield* encodeOption(name, kind, record[key]));
      }
    }
    return parts;
  });

const parenthesized = (parts: readonly string[]): readonly string[] =>
  parts.length === 0 ? [] : [`(${parts.join(", ")})`];

/** `[ONLY] name [*] [(column, …)] [, …]`, when a table is next. */
const readTables = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    if (!(yield* peek(state, words.only)) && !(yield* peek(state, names.columnId))) {
      return undefined;
    }
    const columns = columnList(names);
    const tables: VacuumTable[] = [];
    do {
      const { only, value } = yield* decodeRelationExpr(state, decodeQualifiedName(names, state));
      const listed = (yield* peek(state, openParen)) ? yield* need(state, columns) : undefined;
      tables.push({
        ...value,
        ...flag("only", only),
        ...(listed === undefined ? {} : { columns: listed }),
      });
    } while ((yield* take(state, comma)) !== undefined);
    return tables;
  });

/** `VACUUM` or `ANALYZE` in the parenthesized form. */
const encodeVacuum = (
  names: PostgresNames,
  verb: string,
  table: OptionTable,
  value: Analyze | Vacuum,
): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const parts = [verb];
    if (value.options !== undefined) {
      const options = yield* encodeOptions(table, value.options);
      parts.push(...parenthesized(yield* nonEmpty(options, "option")));
    }
    if (value.tables !== undefined) {
      const tables: string[] = [];
      for (const item of yield* nonEmpty(value.tables, "table")) {
        if (!isFlag(item.only)) {
          return yield* encodeError("only is absent or true");
        }
        const name = yield* encodeQualifiedName(names, item);
        const columns =
          item.columns === undefined ? "" : ` ${yield* columnList(names).encode(item.columns)}`;
        tables.push(`${item.only ? "ONLY " : ""}${name}${columns}`);
      }
      parts.push(tables.join(", "));
    }
    return parts.join(" ");
  });

export const vacuumRule = (names: PostgresNames): Codec<Vacuum> =>
  statementCodec<Vacuum>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.vacuum)) === undefined) {
          return yield* Effect.fail(parseError(start, "VACUUM"));
        }
        let options: VacuumOptions | undefined;
        if ((yield* take(state, openParen)) !== undefined) {
          options = yield* readOptions<VacuumOptions>(names, state, vacuumOptions, "VACUUM");
        } else {
          const full = (yield* take(state, words.full)) !== undefined;
          const freeze = (yield* take(state, words.freeze)) !== undefined;
          const verbose = (yield* take(state, words.verbose)) !== undefined;
          const analyze = yield* takeAnalyze(state);
          if (full || freeze || verbose || analyze) {
            options = {
              ...flag("full", full),
              ...flag("freeze", freeze),
              ...flag("verbose", verbose),
              ...flag("analyze", analyze),
            };
          }
        }
        const tables = yield* readTables(names, state);
        return {
          _tag: "Vacuum" as const,
          ...(options === undefined ? {} : { options }),
          ...(tables === undefined ? {} : { tables }),
        };
      }),
    (value) => encodeVacuum(names, "VACUUM", vacuumOptions, value),
  );

export const analyzeRule = (names: PostgresNames): Codec<Analyze> =>
  statementCodec<Analyze>(
    (state, start) =>
      Effect.gen(function* () {
        if (!(yield* takeAnalyze(state))) {
          return yield* Effect.fail(parseError(start, "ANALYZE"));
        }
        const options: AnalyzeOptions | undefined =
          (yield* take(state, openParen)) !== undefined
            ? yield* readOptions<AnalyzeOptions>(names, state, analyzeOptions, "ANALYZE")
            : (yield* take(state, words.verbose)) !== undefined
              ? { verbose: true }
              : undefined;
        const tables = yield* readTables(names, state);
        return {
          _tag: "Analyze" as const,
          ...(options === undefined ? {} : { options }),
          ...(tables === undefined ? {} : { tables }),
        };
      }),
    (value) => encodeVacuum(names, "ANALYZE", analyzeOptions, value),
  );

export const clusterRule = (names: PostgresNames): Codec<Cluster> =>
  statementCodec<Cluster>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.cluster)) === undefined) {
          return yield* Effect.fail(parseError(start, "CLUSTER"));
        }
        const listed = (yield* take(state, openParen)) !== undefined;
        const options = listed
          ? yield* readOptions<{ readonly verbose?: boolean }>(
              names,
              state,
              clusterOptions,
              "CLUSTER",
            )
          : (yield* take(state, words.verbose)) !== undefined
            ? { verbose: true }
            : {};
        if (!(yield* peek(state, names.columnId))) {
          return { _tag: "Cluster" as const, ...options };
        }
        let target = yield* decodeQualifiedName(names, state);
        let index: string | undefined;
        if ((yield* take(state, words.using)) !== undefined) {
          index = yield* need(state, names.columnId);
        } else if (
          // `CLUSTER index ON table`, which takes no option list and no schema on the index.
          !listed &&
          target.schema === undefined &&
          (yield* take(state, words.on)) !== undefined
        ) {
          index = target.name;
          target = yield* decodeQualifiedName(names, state);
        }
        return {
          _tag: "Cluster" as const,
          ...options,
          ...(target.schema === undefined ? {} : { schema: target.schema }),
          table: target.name,
          ...(index === undefined ? {} : { index }),
        };
      }),
    (value) =>
      Effect.gen(function* () {
        const { _tag, index, schema, table, ...options } = value;
        const parts = ["CLUSTER", ...parenthesized(yield* encodeOptions(clusterOptions, options))];
        if (table !== undefined) {
          parts.push(
            yield* encodeQualifiedName(names, {
              name: table,
              ...(schema === undefined ? {} : { schema }),
            }),
          );
          if (index !== undefined) {
            parts.push("USING", yield* names.columnId.encode(index));
          }
        } else if (index !== undefined || schema !== undefined) {
          return yield* encodeError("CLUSTER takes a schema and an index only with a table");
        }
        return parts.join(" ");
      }),
  );

const isQualified = (kind: ReindexKind): boolean => kind === "INDEX" || kind === "TABLE";

const isOptionallyNamed = (kind: ReindexKind): boolean => kind === "DATABASE" || kind === "SYSTEM";

export const reindexRule = (names: PostgresNames): Codec<Reindex> =>
  statementCodec<Reindex>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.reindex)) === undefined) {
          return yield* Effect.fail(parseError(start, "REINDEX"));
        }
        let options: Pick<Reindex, "concurrently" | "tablespace" | "verbose"> = {};
        if ((yield* take(state, openParen)) !== undefined) {
          options = yield* readOptions<typeof options>(names, state, reindexOptions, "REINDEX");
        }
        let kind: ReindexKind | undefined;
        for (const [candidate, word] of reindexKinds) {
          if (kind === undefined && (yield* take(state, word)) !== undefined) {
            kind = candidate;
          }
        }
        if (kind === undefined) {
          return yield* rejectAt(state.cursor, "INDEX, TABLE, SCHEMA, DATABASE or SYSTEM");
        }
        // PostgreSQL appends the key word to the options, so it wins over a written one.
        if ((yield* take(state, words.concurrently)) !== undefined) {
          options = { ...options, concurrently: true };
        }
        const target: Partial<QualifiedName> = isQualified(kind)
          ? yield* decodeQualifiedName(names, state)
          : isOptionallyNamed(kind) && !(yield* peek(state, names.columnId))
            ? {}
            : { name: yield* need(state, names.columnId) };
        return { _tag: "Reindex" as const, kind, ...options, ...target };
      }),
    (value) =>
      Effect.gen(function* () {
        const { _tag, concurrently, kind, name, schema, ...rest } = value;
        if (!reindexKinds.some(([known]) => known === kind)) {
          return yield* encodeError("REINDEX takes INDEX, TABLE, SCHEMA, DATABASE or SYSTEM");
        }
        if (name === undefined && !isOptionallyNamed(kind)) {
          return yield* encodeError(`REINDEX ${kind} takes a name`);
        }
        if (schema !== undefined && !isQualified(kind)) {
          return yield* encodeError(`REINDEX ${kind} takes no schema`);
        }
        const options = concurrently === true ? rest : { ...rest, concurrently };
        const parts = [
          "REINDEX",
          ...parenthesized(yield* encodeOptions(reindexOptions, options)),
          kind,
          ...(concurrently === true ? ["CONCURRENTLY"] : []),
        ];
        if (name !== undefined) {
          parts.push(
            yield* encodeQualifiedName(names, {
              name,
              ...(schema === undefined ? {} : { schema }),
            }),
          );
        }
        return parts.join(" ");
      }),
  );

export const checkpointRule = (): Codec<Checkpoint> =>
  statementCodec<Checkpoint>(
    (state, start) =>
      Effect.gen(function* () {
        if ((yield* take(state, words.checkpoint)) === undefined) {
          return yield* Effect.fail(parseError(start, "CHECKPOINT"));
        }
        return { _tag: "Checkpoint" as const };
      }),
    () => Effect.succeed("CHECKPOINT"),
  );
