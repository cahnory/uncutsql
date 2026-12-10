// Which `ALTER TABLE … DROP COLUMN` SQLite refuses because of the table's own declarations and
// indexes (ADR 0036 Decision 3). Views and triggers are resolved by the model.
import type { CreateIndex } from "./codecs/create-index/create-index-rule.ts";
import type { CreateTable } from "./codecs/create-table-statement/create-table-statement-rule.ts";
import { columnReferences, rowidNames } from "./data-resolution.ts";
import { foldIdentifier } from "./schema-identity.ts";

export interface DropColumnRefusal {
  readonly code: "DependentObject" | "IncompatibleChange";
  readonly reason: string;
}

/** The folded names of a key's columns. */
const keyColumns = (constraint: object): readonly string[] =>
  (
    (constraint as { readonly columns?: readonly (string | { readonly column: string })[] })
      .columns ?? []
  ).map((item) => foldIdentifier(typeof item === "string" ? item : item.column));

const reads = (value: unknown, column: string): boolean =>
  columnReferences(value).some((item) => foldIdentifier(item.parts.at(-1)!) === column);

/** SQLite reads a string index term that names a column as that column. */
const termReads = (term: unknown, column: string): boolean => {
  const node = term as {
    readonly _tag: string;
    readonly operand?: unknown;
    readonly value?: string;
  };
  if (node._tag === "CollateExpression") {
    return termReads(node.operand, column);
  }
  return node._tag === "StringLiteral"
    ? foldIdentifier(node.value!) === column
    : reads(node, column);
};

/** `column` is the folded name of a column of `table`. */
export const refusedDropColumn = (
  table: CreateTable,
  indexes: readonly CreateIndex[],
  column: string,
  rowid: boolean,
): DropColumnRefusal | undefined => {
  const incompatible = (reason: string) => ({ code: "IncompatibleChange" as const, reason });
  const used = (holder: string) => ({
    code: "DependentObject" as const,
    reason: `${holder} uses the column`,
  });
  const dropped = table.columns.find((item) => foldIdentifier(item.name) === column)!;
  const others = table.columns.filter((item) => item !== dropped);
  for (const [tag, words] of [
    ["PrimaryKey", "PRIMARY KEY"],
    ["Unique", "UNIQUE"],
  ] as const) {
    if (
      dropped.constraints.some((item) => item._tag === tag) ||
      table.tableConstraints.some((item) => item._tag === tag && keyColumns(item).includes(column))
    ) {
      return incompatible(`SQLite does not drop a ${words} column`);
    }
  }
  if (rowid && rowidNames.has(column)) {
    return incompatible("SQLite versions disagree on dropping a rowid alias");
  }
  if (others.every((item) => item.constraints.some(({ _tag }) => _tag === "Generated"))) {
    return incompatible("the table needs another column that is not generated");
  }
  const index = indexes.find(
    ({ terms, where }) =>
      terms.some((term) => termReads(term.expression, column)) || reads(where, column),
  );
  if (index) {
    return used(`index ${index.name}`);
  }
  // The constraints of the dropped column go with it.
  for (const other of others) {
    for (const item of other.constraints) {
      if (item._tag === "Check" && reads(item, column)) {
        return used(`a CHECK constraint of column ${other.name}`);
      }
      if (item._tag === "Generated" && reads(item, column)) {
        return used(`generated column ${other.name}`);
      }
    }
  }
  for (const item of table.tableConstraints) {
    if (item._tag === "Check" && reads(item, column)) {
      return used("a CHECK constraint of the table");
    }
    if (item._tag === "ForeignKey" && keyColumns(item).includes(column)) {
      return used("a foreign key of the table");
    }
  }
  return undefined;
};
