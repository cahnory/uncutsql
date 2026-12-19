import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseStatistics,
  DatabaseTable,
  TableIdentity,
} from "@uncutsql/core";
import { stringList } from "@uncutsql/core/utils";

import type { LikeOption } from "../codecs/create-table/types.ts";
import type { Expression } from "../codecs/expression/types.ts";
import type { StatisticsTerm } from "../codecs/statistics.ts";
import {
  checkName,
  columnsAddition,
  derivedIndexName,
  excludeElements,
  excludeName,
  makeObjectName,
  namedConstraints,
  notNullName,
  sequenceNameProperty,
  sequencePersistenceProperty,
} from "../migration/names.ts";
import { collateKind, compressionKind, createdValid, storageKind } from "./constraints.ts";
import { concurrentlyOption, includeOption, withoutAlterOptions } from "./indexes.ts";
import { derivedStatisticsName, statisticsDefinition, statisticsParts } from "./statistics.ts";
import { internalStateKeys } from "./trigger-states.ts";

/*
 * `CREATE TABLE … LIKE source` (ADR 0056 Decision 10.1), as PostgreSQL 18.7 copies a table
 * (`transformTableLikeClause`, checked natively in `tests/native/create-table-like.ts`): names,
 * types, collations and `NOT NULL` constraints always, with the constraint's name and `NO INHERIT`;
 * the rest by option. The copy is local: it holds no inheritance mark, whatever the source is.
 */

/** The options that `INCLUDING` and `EXCLUDING` switch. */
export interface LikeFlags {
  readonly comments: boolean;
  readonly compression: boolean;
  readonly constraints: boolean;
  readonly defaults: boolean;
  readonly generated: boolean;
  readonly identity: boolean;
  readonly indexes: boolean;
  readonly statistics: boolean;
  readonly storage: boolean;
}

/** The flags of the options, which apply in order: `ALL` switches every one. */
export const likeFlags = (options: readonly LikeOption[]): LikeFlags => {
  const flags = {
    comments: false,
    compression: false,
    constraints: false,
    defaults: false,
    generated: false,
    identity: false,
    indexes: false,
    statistics: false,
    storage: false,
  };
  for (const { include, kind } of options) {
    if (kind === "ALL") {
      for (const key of Object.keys(flags) as (keyof LikeFlags)[]) {
        flags[key] = include;
      }
    } else {
      flags[kind.toLowerCase() as keyof LikeFlags] = include;
    }
  }
  return flags;
};

/**
 * The extended statistics `INCLUDING STATISTICS` copies (ADR 0061 Decision 14.3), as PostgreSQL's
 * `generateClonedExtStatsStmt` makes them: each object of `source`, in the order the model holds
 * them, on `table` with its columns, expressions and kinds. The statistics target and the owner are
 * not copied (checked natively). Each copy is named as `CREATE STATISTICS` names it for `table`,
 * numbered while `taken` says the name is used or an earlier copy took it.
 */
export const likeStatistics = (
  source: readonly DatabaseStatistics[],
  table: TableIdentity,
  taken: (name: string) => boolean,
): readonly DatabaseStatistics[] => {
  const used = new Set<string>();
  return source.map((item) => {
    const { columns, expressions, kinds } = statisticsParts(item);
    const terms: StatisticsTerm[] = [
      ...columns.map((column): StatisticsTerm => ({ _tag: "StatisticsColumn", column })),
      ...expressions.map((expression): StatisticsTerm => ({
        _tag: "StatisticsExpression",
        expression: expression as Expression,
      })),
    ];
    const name = derivedStatisticsName(
      table.name,
      terms,
      (candidate) => used.has(candidate) || taken(candidate),
    );
    used.add(name);
    return {
      definition: statisticsDefinition({ columns, expressions, kinds }),
      identity: { name, schema: table.schema! },
      name,
      target: { name: table.name, schema: table.schema! },
    };
  });
};

/** The constraint without the marks of its inheritance in the source and its own comment. */
const local = (item: Constraint): Constraint => {
  const { inherited: _inherited, local: _local, ...rest } = item.properties;
  return { ...item, properties: rest };
};

const withName = (item: Constraint, name: string, derived: string): Constraint => {
  const { name: _name, ...rest } = item.properties;
  return { ...item, properties: name === derived ? rest : { ...rest, name } };
};

/** A `LIKE` element resolved against its source: what it copies before the new table's names exist. */
export interface LikeCopy {
  /** The `CHECK` constraints, as table constraints. */
  readonly checks: readonly Constraint[];
  readonly columns: readonly DatabaseColumn[];
  readonly flags: LikeFlags;
  /** The indexes of the source, with their names there. */
  readonly indexes: readonly DatabaseIndex[];
  /** The key of the source in the comment slots. */
  readonly key: string;
  readonly source: DatabaseTable;
  /** The source is a view, whose column comments have their own slot. */
  readonly view?: true;
}

/** A copy with the keys and indexes that `INCLUDING INDEXES` gave the new table. */
export interface LikeResult {
  readonly copy: LikeCopy;
  readonly indexes: LikeIndexes["indexes"];
}

/** The columns a `LIKE` copies, with the target `table` their `NOT NULL` names are derived for. */
export const likeColumns = (
  source: DatabaseTable,
  flags: LikeFlags,
  table: string,
): readonly DatabaseColumn[] => {
  const notNulls = new Map(
    namedConstraints(source).flatMap((item) =>
      item.kind === "NotNull" && item.column !== undefined
        ? [[item.column, item.name] as const]
        : [],
    ),
  );
  return source.columns.map((column) => {
    const entries = column.constraints;
    const leading = entries.filter(
      (item) =>
        item.kind === collateKind ||
        (flags.storage && item.kind === storageKind) ||
        (flags.compression && item.kind === compressionKind),
    );
    const name = notNulls.get(column.name);
    const notNull = entries.find((item) => item.kind === "NotNull");
    const rest: Constraint[] = [];
    if (name !== undefined) {
      // PostgreSQL gives the new table's constraint the source's name.
      const { notValid: _valid, ...properties } = local(
        notNull ?? { kind: "NotNull", properties: {} },
      ).properties;
      rest.push(withName({ kind: "NotNull", properties }, name, notNullName(table, column.name)));
    }
    for (const item of entries) {
      if (
        (flags.defaults && item.kind === "Default") ||
        (flags.generated && item.kind === "Generated")
      ) {
        rest.push(item);
      } else if (flags.identity && item.kind === "Identity") {
        // The new sequence is named for the new table and has its persistence.
        const {
          [sequenceNameProperty]: _name,
          [sequencePersistenceProperty]: _persistence,
          ...properties
        } = item.properties;
        rest.push({ ...item, properties });
      }
    }
    return { ...column, constraints: [...leading, ...rest] };
  });
};

/** The `CHECK` constraints a `LIKE` copies, as the new table's table constraints. */
export const likeChecks = (source: DatabaseTable, table: string): readonly Constraint[] =>
  namedConstraints(source).flatMap((item) =>
    item.kind === "Check" && item.constraint !== undefined
      ? [
          withName(
            createdValid(local(item.constraint)),
            item.name,
            checkName(table, item.constraint.properties["expression"]),
          ),
        ]
      : [],
  );

/** A key of the source as a table constraint without a name. */
const keyOf = (item: Constraint, column?: string): Constraint => {
  const { dependsOn: _depends, name: _name, ...rest } = item.properties;
  const properties = Object.fromEntries(
    Object.entries(rest).filter(([key]) => !internalStateKeys.includes(key)),
  );
  return {
    kind: item.kind,
    properties: column === undefined ? properties : { ...properties, columns: [column] },
  } as Constraint;
};

/** The primary key, unique and exclusion constraints of the source, in order. */
const sourceKeys = (source: DatabaseTable): readonly Constraint[] =>
  namedConstraints(source).flatMap((item) =>
    item.constraint !== undefined &&
    (item.kind === "PrimaryKey" || item.kind === "Unique" || item.kind === "Exclude")
      ? [keyOf(item.constraint, item.column)]
      : [],
  );

/** What `INCLUDING INDEXES` copies, named for the new table. */
export interface LikeIndexes {
  readonly constraints: readonly Constraint[];
  /** The indexes with their new names, and the name each had in the source. */
  readonly indexes: readonly { readonly from: string; readonly index: DatabaseIndex }[];
}

/**
 * The keys and indexes of `source` named as PostgreSQL names them for `table`: the derived name,
 * with a counter while `taken` says another relation has it or an earlier copy took it. A name
 * the model derives itself is left out of the constraint. The source's names are not kept.
 */
export const likeIndexes = (
  source: DatabaseTable,
  indexes: readonly DatabaseIndex[],
  table: string,
  taken: (name: string) => boolean,
): LikeIndexes => {
  const used = new Set<string>();
  const unavailable = (name: string) => taken(name) || used.has(name);
  /** `name1[_name2]_label`, then `label1`, `label2`, … while the name is unavailable. */
  const choose = (addition: string | undefined, label: string): string => {
    let name = makeObjectName(table, addition, label);
    for (let pass = 1; unavailable(name); pass++) {
      name = makeObjectName(table, addition, `${label}${pass}`);
    }
    used.add(name);
    return name;
  };
  const constraints = sourceKeys(source).map((item) => {
    const include = stringList(item.properties["include"]);
    const columns = [...stringList(item.properties["columns"]), ...include];
    const [base, name] =
      item.kind === "PrimaryKey"
        ? [makeObjectName(table, undefined, "pkey"), choose(undefined, "pkey")]
        : item.kind === "Unique"
          ? [
              makeObjectName(table, columnsAddition(columns), "key"),
              choose(columnsAddition(columns), "key"),
            ]
          : [
              excludeName(table, excludeElements(item), include, () => false),
              excludeName(table, excludeElements(item), include, unavailable),
            ];
    used.add(name);
    return name === base ? item : { ...item, properties: { ...item.properties, name } };
  });
  return {
    constraints,
    indexes: indexes.map((index) => {
      const include = index.options?.[includeOption];
      const terms = index.terms as unknown as readonly { readonly expression: Expression }[];
      const written = Array.isArray(include) ? (include as readonly string[]) : undefined;
      const name = derivedIndexName(table, terms, written, unavailable);
      used.add(name);
      // The copy is created plainly: no extension dependency, statistics target or `CONCURRENTLY`.
      const stripped = withoutAlterOptions(index);
      const { [concurrentlyOption]: _concurrently, ...options } = stripped.options ?? {};
      const { options: _o, ...bare } = stripped;
      return {
        from: index.name,
        index: {
          ...bare,
          ...(Object.keys(options).length > 0 ? { options } : {}),
          key: name,
          name,
        },
      };
    }),
  };
};
