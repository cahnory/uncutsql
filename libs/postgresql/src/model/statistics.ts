import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import { tableKey } from "@uncutsql/core";
import type {
  DatabaseSchema,
  DatabaseStatistics,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, isRecord } from "@uncutsql/core/utils";

import type { Expression } from "../codecs/expression/types.ts";
import { statisticsKinds } from "../codecs/statistics.ts";
import type {
  AlterStatisticsOwner,
  AlterStatisticsSetTarget,
  CreateStatistics,
  StatisticsKind,
  StatisticsTerm,
} from "../codecs/statistics.ts";
import { columnsAddition, makeObjectName } from "../migration/names.ts";
import { rewriteRelation } from "./column-uses.ts";
import type { RelationChange } from "./column-uses.ts";
import { dataTypeLabel } from "./data-type.ts";
import type { DataType } from "./data-type.ts";
import { ownerOption } from "./identity.ts";
import type { ColumnsOf, Entry } from "./scopes.ts";

/*
 * Extended statistics of ADR 0061 Decision 14.2. The identity is the schema and the name (names are
 * unique per schema, whatever the table), `target` the table. `definition` keys, as PostgreSQL's
 * `pg_statistic_ext` holds them: `columns` (the column names in the order of the table, `stxkeys`;
 * absent without a bare column), `expressions` (the resolved expressions in written order,
 * `stxexprs`, columns unqualified; absent without one), `postgresql:kinds` (a subset of `ndistinct`,
 * `dependencies`, `mcv` in that order; absent when every kind applies, and for a single expression),
 * `postgresql:owner` (ADR 0061 Decision 2.3) and `postgresql:statisticsTarget` (an integer from 0 to
 * 10000; absent at `DEFAULT`, which `-1` is).
 */

const kindsOption = "postgresql:kinds";
export const statisticsTargetOption = "postgresql:statisticsTarget";

/** PostgreSQL's `STATS_MAX_DIMENSIONS`. */
export const maxStatisticsTerms = 8;

/** PostgreSQL's `MAX_STATISTICS_TARGET`. */
const maxStatisticsTarget = 10000;

/**
 * PostgreSQL's refusal of a type with no default btree operator class (`CreateStatistics`,
 * 0A000): for a column, or for an expression among several terms. The type is written as
 * `format_type_be` does, without the schema `public`.
 */
export const noBtreeClassMessage = (type: DataType, column?: string): string => {
  const { schema: _schema, ...unqualified } = type;
  const written = dataTypeLabel(type.schema === "public" ? (unqualified as DataType) : type);
  return column === undefined
    ? `expression cannot be used in multivariate statistics because its type ${written} has no default btree operator class`
    : `column ${JSON.stringify(column)} cannot be used in statistics because its type ${written} has no default btree operator class`;
};

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** The statistics of the model sorted by schema and name. */
export const byStatistics = (left: DatabaseStatistics, right: DatabaseStatistics): number =>
  compareCodePoints(tableKey(left.identity), tableKey(right.identity));

/** The statistics on the relations `gone`, taken out of `statistics`. */
export const dropStatisticsOn = (
  statistics: Map<string, DatabaseStatistics> | undefined,
  gone: ReadonlySet<string>,
): void => {
  for (const [id, item] of statistics ?? []) {
    if (gone.has(tableKey(item.target))) {
      statistics!.delete(id);
    }
  }
};

/** The statistics on the table `key`, which now has the identity `next`: they keep their own. */
export const retargetStatistics = (
  statistics: Map<string, DatabaseStatistics> | undefined,
  key: string,
  next: TableIdentity,
): void => {
  for (const [id, item] of statistics ?? []) {
    if (tableKey(item.target) === key) {
      statistics!.set(id, {
        ...item,
        target: { ...item.target, name: next.name, schema: next.schema! },
      });
    }
  }
};

/** The expressions a statistics object reads, as the model holds them. */
export const statisticsExpressions = (item: DatabaseStatistics): readonly unknown[] =>
  ((item.definition as Readonly<Record<string, unknown>>)["expressions"] as
    | readonly unknown[]
    | undefined) ?? [];

/** What a statistics object holds, as the model keeps it. */
export const statisticsParts = (item: DatabaseStatistics) => {
  const definition = item.definition as Readonly<Record<string, unknown>>;
  return {
    columns: (definition["columns"] as readonly string[] | undefined) ?? [],
    expressions: (definition["expressions"] as readonly unknown[] | undefined) ?? [],
    kinds: definition[kindsOption] as readonly StatisticsKind[] | undefined,
    owner: definition[ownerOption] as string | undefined,
    target: definition[statisticsTargetOption] as number | undefined,
  };
};

/**
 * The statistics with `change` applied to the columns and expressions they read, as for policies:
 * a renamed column. `used` says whether they read the changed column.
 */
export const rewriteStatistics = (
  item: DatabaseStatistics,
  change: RelationChange,
  read: ColumnsOf,
): {
  readonly statistics: DatabaseStatistics;
  readonly unsupported?: string;
  readonly used: boolean;
} => {
  const { columns, expressions } = statisticsParts(item);
  const own: Entry = {
    columns: read(item.target.schema!, item.target.name),
    name: item.target.name,
    relation: tableKey(item.target),
    schema: item.target.schema!,
  };
  const rewritten = expressions.map((expression) =>
    rewriteRelation(expression, change, read, [own]),
  );
  const onTable = change.column !== undefined && change.relation === tableKey(item.target);
  const listed = onTable && columns.includes(change.column!.from);
  const unsupported = rewritten.find((result) => result.unsupported !== undefined)?.unsupported;
  const changed = rewritten.some((result, at) => result.node !== expressions[at]);
  const used = listed || rewritten.some((result) => result.used);
  if (!listed && !changed) {
    return { statistics: item, ...(unsupported === undefined ? {} : { unsupported }), used };
  }
  const definition = item.definition as Readonly<Record<string, SchemaValue>>;
  return {
    statistics: {
      ...item,
      definition: {
        ...definition,
        ...(columns.length === 0
          ? {}
          : {
              columns: listed
                ? columns.map((name) => (name === change.column!.from ? change.column!.to : name))
                : [...columns],
            }),
        ...(expressions.length === 0
          ? {}
          : { expressions: rewritten.map((result) => result.node as SchemaValue) }),
      },
    },
    ...(unsupported === undefined ? {} : { unsupported }),
    used,
  };
};

/** The kinds as the model records them: absent when all apply. */
export const modelKinds = (
  kinds: readonly StatisticsKind[] | undefined,
): readonly StatisticsKind[] | undefined => {
  if (kinds === undefined) {
    return undefined;
  }
  const given = statisticsKinds.filter((kind) => kinds.includes(kind));
  return given.length === statisticsKinds.length ? undefined : given;
};

/** The `definition` of statistics from what the statement read. */
export const statisticsDefinition = (parts: {
  readonly columns: readonly string[];
  readonly expressions: readonly unknown[];
  readonly kinds?: readonly StatisticsKind[] | undefined;
  readonly owner?: string | undefined;
  readonly target?: number | undefined;
}): Record<string, SchemaValue> => ({
  ...(parts.columns.length === 0 ? {} : { columns: [...parts.columns] }),
  ...(parts.expressions.length === 0
    ? {}
    : { expressions: parts.expressions as unknown as SchemaValue[] }),
  ...(parts.kinds === undefined ? {} : { [kindsOption]: [...parts.kinds] }),
  ...(parts.owner === undefined ? {} : { [ownerOption]: parts.owner }),
  ...(parts.target === undefined ? {} : { [statisticsTargetOption]: parts.target }),
});

/**
 * `ChooseExtendedStatisticName` (statscmds.c): the table's name, the column names or `expr` in
 * written order, and `stat`, shortened to 63 bytes, numbered while a statistics object of the
 * schema has the name.
 */
export const derivedStatisticsName = (
  table: string,
  terms: readonly StatisticsTerm[],
  taken: (name: string) => boolean,
): string => {
  const addition = columnsAddition(
    terms.map((term) => (term._tag === "StatisticsColumn" ? term.column : "expr")),
  );
  for (let pass = 0; ; pass++) {
    const name = makeObjectName(table, addition, pass === 0 ? "stat" : `stat${pass}`);
    if (!taken(name)) {
      return name;
    }
  }
};

const definitionKeys = new Set([
  "columns",
  "expressions",
  kindsOption,
  ownerOption,
  statisticsTargetOption,
]);

/** The statements that write a statistics object of the model: the creation, then its settings. */
export const statisticsSyntax = (
  item: DatabaseStatistics,
): Effect.Effect<
  readonly (AlterStatisticsOwner | AlterStatisticsSetTarget | CreateStatistics)[],
  EncodeError
> =>
  Effect.gen(function* () {
    const definition: unknown = item.definition;
    if (
      !isRecord(item) ||
      !isRecord(definition) ||
      !isRecord(item.identity) ||
      typeof item.identity.schema !== "string" ||
      typeof item.name !== "string" ||
      item.identity.name !== item.name ||
      !isRecord(item.target) ||
      typeof item.target.schema !== "string"
    ) {
      return yield* refuse("Database model contains malformed statistics");
    }
    const label = `Statistics ${item.name}`;
    if (Object.keys(definition).some((key) => !definitionKeys.has(key))) {
      return yield* refuse(`${label} has a definition key PostgreSQL does not write`);
    }
    const columns = definition["columns"] ?? [];
    const expressions = definition["expressions"] ?? [];
    if (
      !Array.isArray(columns) ||
      columns.some((column) => typeof column !== "string") ||
      new Set(columns).size !== columns.length ||
      !Array.isArray(expressions) ||
      expressions.some((expression) => !isRecord(expression))
    ) {
      return yield* refuse(`${label} has malformed columns or expressions`);
    }
    const total = columns.length + expressions.length;
    if (total === 0 || total > maxStatisticsTerms || (total === 1 && columns.length === 1)) {
      return yield* refuse(`${label} has a number of columns and expressions PostgreSQL refuses`);
    }
    const kinds = definition[kindsOption];
    if (
      kinds !== undefined &&
      (total === 1 ||
        !Array.isArray(kinds) ||
        kinds.length === 0 ||
        kinds.length === statisticsKinds.length ||
        kinds.some((kind, at) => kind !== statisticsKinds.filter((one) => kinds.includes(one))[at]))
    ) {
      return yield* refuse(`${label} has kinds PostgreSQL does not write`);
    }
    const owner = definition[ownerOption];
    if (owner !== undefined && (typeof owner !== "string" || owner === "")) {
      return yield* refuse(`${label} has a malformed owner`);
    }
    const level = definition[statisticsTargetOption];
    if (
      level !== undefined &&
      (typeof level !== "number" ||
        !Number.isInteger(level) ||
        level < 0 ||
        level > maxStatisticsTarget)
    ) {
      return yield* refuse(`${label} has a malformed statistics target`);
    }
    const name = { name: item.name, schema: item.identity.schema };
    return [
      {
        _tag: "CreateStatistics",
        ...(kinds === undefined ? {} : { kinds: kinds as readonly StatisticsKind[] }),
        ...name,
        table: item.target.name,
        tableSchema: item.target.schema,
        terms: [
          ...(columns as readonly string[]).map((column): StatisticsTerm => ({
            _tag: "StatisticsColumn",
            column,
          })),
          ...(expressions as readonly unknown[]).map((expression): StatisticsTerm => ({
            _tag: "StatisticsExpression",
            expression: expression as Expression,
          })),
        ],
      },
      ...(level === undefined
        ? []
        : [
            {
              _tag: "AlterStatisticsSetTarget" as const,
              ...name,
              target: String(level),
            },
          ]),
      ...(owner === undefined
        ? []
        : [{ _tag: "AlterStatisticsOwner" as const, ...name, role: owner }]),
    ];
  });

/** The statements that write every statistics object of a model, in order. */
export const statisticsStatements = (
  model: DatabaseSchema,
): Effect.Effect<
  readonly (AlterStatisticsOwner | AlterStatisticsSetTarget | CreateStatistics)[],
  EncodeError
> =>
  Effect.gen(function* () {
    const statistics: unknown = model.statistics;
    if (statistics !== undefined && !Array.isArray(statistics)) {
      return yield* refuse("Database model contains malformed statistics");
    }
    const written = yield* Effect.forEach(
      [...(model.statistics ?? [])].sort(byStatistics),
      statisticsSyntax,
    );
    return written.flat();
  });

/**
 * The expression with the qualifier of its columns taken off when it names the table of the
 * statistics (`t.a`, `public.t.a`), as PostgreSQL stores them; `foreign` is a qualifier that
 * names another table, which PostgreSQL refuses.
 */
export const withoutQualifiers = (
  node: unknown,
  table: TableIdentity,
): { readonly foreign?: string; readonly node: unknown } => {
  let foreign: string | undefined;
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (!isRecord(value)) {
      return value;
    }
    if (value["_tag"] === "ColumnReference" && value["table"] !== undefined) {
      if (
        value["table"] === table.name &&
        (value["schema"] === undefined || value["schema"] === table.schema)
      ) {
        const { schema: _schema, table: _table, ...rest } = value;
        return rest;
      }
      foreign ??= value["table"] as string;
      return value;
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
  };
  const result = walk(node);
  return { ...(foreign === undefined ? {} : { foreign }), node: result };
};
