// The table that SQLite 3.53's constraint actions of ALTER TABLE leave, or why SQLite refuses
// them (ADR 0036 Decision 3). Existing rows are not checked.
import { taggedNodes } from "@uncutsql/core/utils";

import type {
  AlterTableAddCheck,
  AlterTableDropConstraint,
  AlterTableDropNotNull,
  AlterTableSetNotNull,
} from "./codecs/alter-table.ts";
import type { CreateTable } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import { aggregated } from "./data-flow.ts";
import { columnReferences, rowidNames } from "./data-resolution.ts";
import { foldIdentifier } from "./schema-identity.ts";

export type AlterConstraint =
  | AlterTableAddCheck
  | AlterTableDropConstraint
  | AlterTableDropNotNull
  | AlterTableSetNotNull;

export interface ConstraintRefusal {
  readonly code: "IncompatibleChange" | "UndeclaredColumn";
  readonly column?: string;
  readonly reason: string;
}

export type AlteredConstraints =
  | { readonly refusals: readonly ConstraintRefusal[] }
  | { readonly table: CreateTable };

/** What the statement writes after the table's name, for messages. */
export const constraintAction = (statement: AlterConstraint): string => {
  switch (statement._tag) {
    case "AlterTableAddCheck": {
      const { name } = statement.constraint;
      return name === undefined ? "ADD CHECK" : `ADD CONSTRAINT ${name} CHECK`;
    }
    case "AlterTableDropConstraint":
      return `DROP CONSTRAINT ${statement.constraint}`;
    case "AlterTableDropNotNull":
      return `ALTER COLUMN ${statement.column} DROP NOT NULL`;
    case "AlterTableSetNotNull":
      return `ALTER COLUMN ${statement.column} SET NOT NULL`;
  }
};

interface Item {
  readonly _tag: string;
  readonly name?: string;
}

const named = (item: Item | undefined, name: string) =>
  item?.name !== undefined && foldIdentifier(item.name) === name;

const unnamed = <A extends Item>(item: A): A => {
  const { name: _, ...rest } = item;
  return rest as A;
};

/**
 * The table without the label that names the constraint at `position` of a column, or of the table
 * constraints when `column` is the number of columns; the constraint goes with it when `remove`.
 *
 * A column constraint written after a label and before the next one reads as sharing its name, as
 * does the first table constraint after the last column. SQLite removes the written label, so the
 * name also leaves those. Table constraints are separated by commas, which end a label.
 */
const unlabelled = (
  table: CreateTable,
  column: number,
  position: number,
  remove: boolean,
): CreateTable => {
  const lists: Item[][] = [
    ...table.columns.map((item) => [...item.constraints]),
    [...table.tableConstraints],
  ];
  const list = lists[column]!;
  const target = list[position]!;
  const name = target.name === undefined ? undefined : foldIdentifier(target.name);
  // A constraint that follows another of the same name holds no label of its own.
  if (column < table.columns.length && name !== undefined && !named(list[position - 1], name)) {
    let next = position + 1;
    while (named(list[next], name)) {
      list[next] = unnamed(list[next]!);
      next += 1;
    }
    const carried = lists.at(-1)!;
    if (column === table.columns.length - 1 && next === list.length && named(carried[0], name)) {
      carried[0] = unnamed(carried[0]!);
    }
  }
  if (remove) {
    list.splice(position, 1);
  } else {
    list[position] = unnamed(target);
  }
  return {
    ...table,
    columns: table.columns.map((item, index) => ({
      ...item,
      constraints: lists[index] as unknown as typeof item.constraints,
    })),
    tableConstraints: lists.at(-1) as unknown as CreateTable["tableConstraints"],
  };
};

/**
 * The table without the column at index `column`, as SQLite reads it again: the first table
 * constraint takes the label that ends the last column. A written name equal to the carried one
 * cannot be told apart from it, so it counts as carried, as in `unlabelled`.
 */
export const withoutColumn = (table: CreateTable, column: number): CreateTable => {
  const columns = table.columns.filter((_, index) => index !== column);
  const [first, ...rest] = table.tableConstraints;
  if (column !== table.columns.length - 1 || first === undefined) {
    return { ...table, columns };
  }
  const dropped = table.columns[column]!.constraints.at(-1)?.name;
  const own =
    dropped !== undefined && named(first, foldIdentifier(dropped)) ? unnamed(first) : first;
  const carried = columns.at(-1)?.constraints.at(-1)?.name;
  const next = own.name === undefined && carried !== undefined ? { ...own, name: carried } : own;
  return { ...table, columns, tableConstraints: [next, ...rest] };
};

/** Where the first constraint that `matches` is,in the order SQLite reads them. */
const find = (table: CreateTable, matches: (item: Item) => boolean) => {
  const lists: readonly (readonly Item[])[] = [
    ...table.columns.map((item) => item.constraints),
    table.tableConstraints,
  ];
  for (const [column, list] of lists.entries()) {
    const position = list.findIndex(matches);
    if (position >= 0) {
      return { column, item: list[position]!, position };
    }
  }
  return undefined;
};

/** The expressions SQLite does not admit in a CHECK constraint. */
const prohibited = (expression: unknown): string | undefined => {
  const has = (tag: string) => taggedNodes(expression, tag).length > 0;
  if (
    ["SubqueryExpression", "ExistsExpression", "InQueryExpression", "InTableExpression"].some(has)
  ) {
    return "SQLite prohibits subqueries in CHECK constraints";
  }
  if (has("BindParameter")) {
    return "SQLite prohibits parameters in CHECK constraints";
  }
  if (has("RaiseExpression")) {
    return "SQLite allows RAISE in triggers only";
  }
  if (taggedNodes(expression, "FunctionCall").some((call) => call["over"] !== undefined)) {
    return "SQLite prohibits window functions in CHECK constraints";
  }
  return aggregated(expression)
    ? "SQLite prohibits aggregate functions in CHECK constraints"
    : undefined;
};

const addCheck = (
  table: CreateTable,
  { constraint }: AlterTableAddCheck,
  schema: string,
  rowid: boolean,
): AlteredConstraints => {
  const { name } = constraint;
  if (name !== undefined && find(table, (item) => named(item, foldIdentifier(name)))) {
    return {
      refusals: [
        { code: "IncompatibleChange", reason: `the table already has constraint ${name}` },
      ],
    };
  }
  const reason = prohibited(constraint.expression);
  if (reason !== undefined) {
    return { refusals: [{ code: "IncompatibleChange", reason }] };
  }
  const undeclared = columnReferences(constraint.expression).filter(({ parts }) => {
    const [column, qualifier, qualified] = parts.map(foldIdentifier).reverse();
    return !(
      (qualifier === undefined || qualifier === foldIdentifier(table.name)) &&
      (qualified === undefined || qualified === schema) &&
      (table.columns.some((item) => foldIdentifier(item.name) === column) ||
        (rowid && rowidNames.has(column!)))
    );
  });
  if (undeclared.length) {
    return {
      refusals: undeclared.map(({ parts }) => ({
        code: "UndeclaredColumn",
        column: foldIdentifier(parts.at(-1)!),
        reason: `column ${parts.join(".")} is not declared`,
      })),
    };
  }
  // SQLite writes the constraint last, where the label that ends the last column still names it.
  const carried = table.tableConstraints.length
    ? undefined
    : table.columns.at(-1)?.constraints.at(-1)?.name;
  const added =
    name === undefined && carried !== undefined ? { ...constraint, name: carried } : constraint;
  return { table: { ...table, tableConstraints: [...table.tableConstraints, added] } };
};

/** `table` after the statement. `schema` is the folded schema of the table. */
export const alterConstraints = (
  table: CreateTable,
  statement: AlterConstraint,
  schema: string,
  rowid: boolean,
): AlteredConstraints => {
  if (statement._tag === "AlterTableAddCheck") {
    return addCheck(table, statement, schema, rowid);
  }
  if (statement._tag === "AlterTableDropConstraint") {
    const name = foldIdentifier(statement.constraint);
    const found = find(table, (item) => named(item, name));
    const refuse = (reason: string): AlteredConstraints => ({
      refusals: [{ code: "IncompatibleChange", reason }],
    });
    if (!found) {
      return refuse("the table has no constraint of this name");
    }
    const { _tag } = found.item;
    if (_tag === "PrimaryKey" || _tag === "Unique") {
      const words = _tag === "Unique" ? "UNIQUE" : "PRIMARY KEY";
      return refuse(`SQLite does not drop a ${words} constraint`);
    }
    if (_tag === "ForeignKey" || _tag === "References") {
      return refuse("SQLite versions disagree on dropping a foreign key");
    }
    // SQLite 3.54 drops CHECK and NOT NULL; of any other constraint it drops the name only.
    const remove = _tag === "Check" || _tag === "NotNull";
    return { table: unlabelled(table, found.column, found.position, remove) };
  }
  const column = foldIdentifier(statement.column);
  const index = table.columns.findIndex((item) => foldIdentifier(item.name) === column);
  if (index < 0) {
    return {
      refusals: [
        { code: "UndeclaredColumn", column, reason: "the table does not have this column" },
      ],
    };
  }
  // SQLite removes the first NOT NULL only, and SET writes the new one last.
  const position = table.columns[index]!.constraints.findIndex((item) => item._tag === "NotNull");
  const without = position < 0 ? table : unlabelled(table, index, position, true);
  if (statement._tag === "AlterTableDropNotNull") {
    return { table: without };
  }
  const carried = without.columns[index]!.constraints.at(-1)?.name;
  const { onConflict } = statement;
  const notNull = {
    _tag: "NotNull" as const,
    ...(onConflict === undefined ? {} : { onConflict }),
    ...(carried === undefined ? {} : { name: carried }),
  };
  return {
    table: {
      ...without,
      columns: without.columns.map((item, at) =>
        at === index ? { ...item, constraints: [...item.constraints, notNull] } : item,
      ),
    },
  };
};
