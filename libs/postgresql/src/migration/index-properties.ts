import type { Constraint, DatabaseIndex, SchemaValue } from "@uncutsql/core";

import type { AlterIndex, AlterIndexAction, AlterIndexDependsOn } from "../codecs/alter-index.ts";
import { keyIndexProperties } from "../model/alter-index.ts";
import type { IndexProperties } from "../model/alter-index.ts";
import { hasOwnIndex } from "../model/constraints.ts";
import { dependsOnOption, statisticsOption } from "../model/indexes.ts";
import {
  defaultTablespace,
  parameterKey,
  parametersOption,
  storageParameterOf,
  tablespaceOption,
} from "../model/table-options.ts";
import { resetParameter } from "./table-properties.ts";

/*
 * The properties of an index that `ALTER INDEX` sets (ADR 0056 Decision 2.4): storage parameters,
 * tablespace, statistics targets of expression columns and extension dependencies. A plain index
 * holds them as `postgresql:` options, the index of a primary key or unique constraint as the
 * constraint's `parameters`, `tablespace` and `dependsOn`.
 */

/** The statement of a change of index properties. */
export type IndexAlteration = AlterIndex | AlterIndexDependsOn;

const optionKeys: readonly string[] = [
  dependsOnOption,
  parametersOption,
  statisticsOption,
  tablespaceOption,
];
const keyPropertyKeys: readonly string[] = ["dependsOn", "parameters", "tablespace"];

/** The index without the properties `ALTER INDEX` sets: what a change of them leaves equal. */
export const withoutIndexProperties = (index: DatabaseIndex): DatabaseIndex => {
  const options = index.options;
  if (options === undefined || !optionKeys.some((key) => Object.hasOwn(options, key))) {
    return index;
  }
  const rest = Object.fromEntries(
    Object.entries(options).filter(([key]) => !optionKeys.includes(key)),
  );
  const { options: _options, ...bare } = index;
  return Object.keys(rest).length === 0 ? bare : { ...bare, options: rest };
};

/** Whether `item` is a constraint whose index `ALTER INDEX` can name. */
export const isKeyConstraint = (item: Constraint): boolean => hasOwnIndex(item.kind);

/** The constraint without the properties of its index, which a primary key or unique one holds. */
export const withoutKeyIndexProperties = (item: Constraint): Constraint => {
  if (!isKeyConstraint(item)) {
    return item;
  }
  return {
    ...item,
    properties: Object.fromEntries(
      Object.entries(item.properties).filter(([key]) => !keyPropertyKeys.includes(key)),
    ) as Constraint["properties"],
  };
};

/** The properties of the index of a primary key or unique constraint. */
export const keyPropertiesOf = (item: Constraint): IndexProperties =>
  keyIndexProperties(item.properties as Readonly<Record<string, SchemaValue>>);

/**
 * The statements that give the index `schema.name` the properties `after`. Without `before` the
 * index is new: its parameters and tablespace are in its definition, so only the statistics
 * targets and the dependencies are written. With `before`, each change is a statement of its own,
 * in the order `SET (…)`, `RESET (…)`, `SET TABLESPACE`, statistics, dependencies.
 */
export const indexAlterations = (
  schema: string,
  name: string,
  before: IndexProperties | undefined,
  after: IndexProperties,
): readonly IndexAlteration[] => {
  const statements: IndexAlteration[] = [];
  const alter = (action: AlterIndexAction) =>
    statements.push({ _tag: "AlterIndex", actions: [action], name, schema });
  if (before !== undefined) {
    const old = new Map(before.parameters.map((text) => [parameterKey(text), text]));
    const next = new Map(after.parameters.map((text) => [parameterKey(text), text]));
    const set = [...next].filter(([key, text]) => old.get(key) !== text);
    if (set.length) {
      alter({ _tag: "SetParameters", parameters: set.map(([, text]) => storageParameterOf(text)) });
    }
    const reset = [...old.keys()].filter((key) => !next.has(key));
    if (reset.length) {
      alter({ _tag: "ResetParameters", parameters: reset.map(resetParameter) });
    }
    if (before.tablespace !== after.tablespace) {
      alter({ _tag: "SetTablespace", tablespace: after.tablespace ?? defaultTablespace });
    }
  }
  const targets = new Map(before?.statistics.map((item) => [item.column, item.target]));
  const columns = new Set([...targets.keys(), ...after.statistics.map((item) => item.column)]);
  for (const column of [...columns].toSorted((left, right) => left - right)) {
    const target = after.statistics.find((item) => item.column === column)?.target;
    if (target !== targets.get(column)) {
      alter({
        _tag: "SetStatistics",
        column,
        columnKeyword: true,
        ...(target === undefined ? {} : { target: String(target) }),
      });
    }
  }
  const had = new Set(before?.dependsOn);
  const has = new Set(after.dependsOn);
  for (const [extension, depends] of [
    ...after.dependsOn.filter((item) => !had.has(item)).map((item) => [item, true] as const),
    ...[...had].filter((item) => !has.has(item)).map((item) => [item, false] as const),
  ]) {
    statements.push({ _tag: "AlterIndexDependsOn", depends, extension, name, schema });
  }
  return statements;
};
