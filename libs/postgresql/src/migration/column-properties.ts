import type { DatabaseColumn } from "@uncutsql/core";

import { compressionKind, optionsKind, statisticsKind, storageKind } from "../model/constraints.ts";
import { storageParameterOf } from "../model/table-options.ts";
import type { AlterTableColumnPropertyAction } from "./plan.ts";

/*
 * The `ALTER COLUMN` actions of the column properties `STORAGE`, `COMPRESSION`, `SET STATISTICS`
 * and the attribute options (ADR 0056 Decision 2.4). `STORAGE` and `COMPRESSION` of a new column
 * are written inline by `columnSyntax`; every other case is an action of the table's `ALTER TABLE`.
 */

const properties = (column: DatabaseColumn | undefined, kind: string, key: string) => {
  const value = column?.constraints?.find((item) => item.kind === kind)?.properties[key];
  return value;
};

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const optionTexts = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const optionName = (text: string): string => text.slice(0, text.indexOf("="));

/**
 * The actions that turn the properties of `before` into those of `after`. `before` is absent for a
 * new column, whose storage and compression are inline: only the statistics and options remain.
 * After `ALTER COLUMN … TYPE` (`retyped`) PostgreSQL has put storage and compression back to the
 * new type's defaults, so the wanted ones are written whatever they were before.
 */
export const columnPropertyChanges = (
  before: DatabaseColumn | undefined,
  after: DatabaseColumn,
  retyped: boolean,
): readonly AlterTableColumnPropertyAction[] => {
  const column = after.name;
  const actions: AlterTableColumnPropertyAction[] = [];
  const storage = textOf(properties(after, storageKind, "storage"));
  const compression = textOf(properties(after, compressionKind, "method"));
  if (before !== undefined) {
    const oldStorage = textOf(properties(before, storageKind, "storage"));
    if (retyped ? storage !== undefined : storage !== oldStorage) {
      actions.push({
        _tag: "SetStorage",
        column,
        columnKeyword: true,
        storage: storage?.toLowerCase() ?? "default",
      });
    }
    const oldCompression = textOf(properties(before, compressionKind, "method"));
    if (retyped ? compression !== undefined : compression !== oldCompression) {
      actions.push({
        _tag: "SetCompression",
        column,
        columnKeyword: true,
        compression: compression ?? "default",
      });
    }
  }
  const target = properties(after, statisticsKind, "target");
  const oldTarget = properties(before, statisticsKind, "target");
  if (target !== oldTarget) {
    actions.push({
      _tag: "SetStatistics",
      column,
      columnKeyword: true,
      ...(typeof target === "number" ? { target: String(target) } : {}),
    });
  }
  const options = optionTexts(properties(after, optionsKind, "options"));
  const oldOptions = optionTexts(properties(before, optionsKind, "options"));
  const changed = options.filter((text) => !oldOptions.includes(text));
  if (changed.length) {
    actions.push({
      _tag: "SetColumnOptions",
      column,
      columnKeyword: true,
      parameters: changed.map(storageParameterOf),
    });
  }
  const kept = new Set(options.map(optionName));
  const removed = oldOptions.map(optionName).filter((name) => !kept.has(name));
  if (removed.length) {
    actions.push({
      _tag: "ResetColumnOptions",
      column,
      columnKeyword: true,
      parameters: removed.map((name) => ({ name })),
    });
  }
  return actions;
};
