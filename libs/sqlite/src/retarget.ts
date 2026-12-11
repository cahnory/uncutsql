// The names of one statement that denote a missing object, renamed (ADR 0037 Decision 3). Like
// `rename-references.ts`, the walk reads shapes, so the forms of a derived grammar are covered.
import type { DiffDiagnostic } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { renameAssigned } from "./codecs/data-statements.ts";
import { renameInExpression, renameInTable, renameInTrigger } from "./rename-references.ts";
import { renameUpsertColumns } from "./rename-references.ts";
import { renameInIndex, renameInView } from "./rename-references.ts";
import type { TableRename } from "./rename-references.ts";
import { foldIdentifier } from "./schema-identity.ts";
import type { Statement } from "./schema-rule.ts";

type Node = Readonly<Record<string, unknown>>;

const same = (name: unknown, folded: string): boolean =>
  typeof name === "string" && foldIdentifier(name) === folded;

/** The missing relation, index or trigger; folded names. */
interface Missing {
  readonly name: string;
  readonly schema: string;
}

/** Whether a name that a statement writes denotes `missing`. */
const denotes = (missing: Missing, name: unknown, schema: unknown): boolean =>
  same(name, missing.name) && (schema === undefined || same(schema, missing.schema));

const renameRelation = (statement: Statement, missing: Missing, to: string): Statement => {
  const rename: TableRename = {
    from: missing.name,
    schema: missing.schema,
    to,
    unqualified: true,
  };
  switch (statement._tag) {
    case "AlterTableAddCheck":
      return denotes(missing, statement.name, statement.schema)
        ? {
            ...statement,
            constraint: renameInExpression(
              rename,
              statement.constraint,
              true,
            ) as typeof statement.constraint,
            name: to,
          }
        : statement;
    case "AlterTableAddColumn":
    case "AlterTableDropColumn":
    case "AlterTableDropConstraint":
    case "AlterTableDropNotNull":
    case "AlterTableRename":
    case "AlterTableRenameColumn":
    case "AlterTableSetNotNull":
    case "DropTable":
    case "DropView":
      return denotes(missing, statement.name, statement.schema)
        ? { ...statement, name: to }
        : statement;
    case "CreateIndex":
      return denotes(missing, statement.table, statement.schema)
        ? renameInIndex(rename, statement)
        : statement;
    case "CreateTable":
      return renameInTable(rename, statement, false);
    case "CreateTableAs":
    case "CreateView":
    case "Select":
      return { ...statement, query: renameInView(rename, statement as never).query } as Statement;
    case "CreateTrigger":
      return renameInTrigger(
        rename,
        statement,
        denotes(missing, statement.target.name, statement.target.schema),
      );
    case "Delete":
    case "Insert":
    case "Update": {
      const written = denotes(missing, statement.name, statement.schema);
      const { returning, ...rest } = statement;
      // An alias hides the table's name, except in RETURNING.
      const next = renameInExpression(rename, rest, written && !statement.alias) as typeof rest;
      return {
        ...next,
        ...(returning === undefined
          ? {}
          : {
              returning: (
                renameInExpression(
                  rename,
                  { returning, with: statement.with },
                  written,
                ) as typeof statement
              ).returning,
            }),
        ...(written ? { name: to } : {}),
      } as Statement;
    }
    default:
      return statement;
  }
};

/** Renames the `INDEXED BY` hints that name the missing index. */
const renameHints = (value: unknown, missing: string, to: string): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => renameHints(item, missing, to));
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      (key === "indexHint" || key === "indexed") && isRecord(item) && same(item["name"], missing)
        ? { ...item, name: to }
        : renameHints(item, missing, to),
    ]),
  );
};

/** A relation that a query reads columns from, by the name that qualifies them. */
interface Source {
  readonly isTarget: boolean;
  readonly name: string;
}

/** Innermost first. */
type Levels = readonly (readonly Source[])[];

interface ColumnRename {
  /** Folded. */
  readonly from: string;
  /** The table that misses the column. */
  readonly table: Missing;
  readonly to: string;
}

const sources = (
  rename: ColumnRename,
  from: unknown,
  ctes: ReadonlySet<string>,
): readonly Source[] => {
  if (Array.isArray(from)) {
    return from.flatMap((item) => sources(rename, item, ctes));
  }
  if (!isRecord(from)) {
    return [];
  }
  if (Array.isArray(from["joins"])) {
    return [
      ...sources(rename, from["head"], ctes),
      ...(from["joins"] as readonly Node[]).flatMap((join) => sources(rename, join["right"], ctes)),
    ];
  }
  const alias = typeof from["alias"] === "string" ? foldIdentifier(from["alias"]) : undefined;
  const table = from["table"];
  if (isRecord(table) && typeof table["name"] === "string") {
    const name = foldIdentifier(table["name"]);
    const isTarget =
      from["arguments"] === undefined &&
      denotes(rename.table, table["name"], table["schema"]) &&
      !(table["schema"] === undefined && ctes.has(name));
    return [{ isTarget, name: alias ?? name }];
  }
  const nested = sources(rename, from["from"], ctes);
  return alias === undefined ? nested : [{ isTarget: false, name: alias }];
};

const columnParts = (
  rename: ColumnRename,
  parts: readonly string[],
  levels: Levels,
): readonly string[] => {
  if (!same(parts.at(-1), rename.from)) {
    return parts;
  }
  const qualifier = parts.at(-2);
  // The innermost level that can hold the column decides; without a catalog, an outer table is
  // not reached past another one.
  const level = levels.find((items) =>
    qualifier === undefined ? items.length > 0 : items.some((item) => same(qualifier, item.name)),
  );
  const found = level?.some(
    (item) => item.isTarget && (qualifier === undefined || same(qualifier, item.name)),
  );
  return found ? parts.with(-1, rename.to) : parts;
};

const walkColumns = (
  rename: ColumnRename,
  value: unknown,
  levels: Levels,
  outerCtes: ReadonlySet<string>,
): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => walkColumns(rename, item, levels, outerCtes));
  }
  if (!isRecord(value)) {
    return value;
  }
  const clause = value["with"] as { readonly expressions: readonly { name: string }[] } | undefined;
  const ctes = clause
    ? new Set([...outerCtes, ...clause.expressions.map((item) => foldIdentifier(item.name))])
    : outerCtes;
  if (value["_tag"] === "ColumnReference") {
    return { ...value, parts: columnParts(rename, value["parts"] as readonly string[], levels) };
  }
  const inner =
    value["_tag"] === "SelectQuery" ? [sources(rename, value["from"], ctes), ...levels] : levels;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, walkColumns(rename, item, inner, ctes)]),
  );
};

/** The statement with the missing column renamed; the columns of other statements stay. */
const renameColumn = (statement: Statement, rename: ColumnRename): Statement => {
  const walk = (value: unknown, levels: Levels) => walkColumns(rename, value, levels, new Set());
  const name = (column: string) => (same(column, rename.from) ? rename.to : column);
  switch (statement._tag) {
    case "AlterTableAddCheck": {
      const table = { isTarget: true, name: foldIdentifier(statement.name) };
      return denotes(rename.table, statement.name, statement.schema)
        ? {
            ...statement,
            constraint: walk(statement.constraint, [[table]]) as typeof statement.constraint,
          }
        : statement;
    }
    case "AlterTableDropColumn":
    case "AlterTableDropNotNull":
    case "AlterTableRenameColumn":
    case "AlterTableSetNotNull":
      return denotes(rename.table, statement.name, statement.schema)
        ? { ...statement, column: name(statement.column) }
        : statement;
    case "Select":
      return walk(statement, []) as Statement;
    case "Delete":
    case "Insert":
    case "Update": {
      const written = denotes(rename.table, statement.name, statement.schema);
      const { returning, ...body } = statement;
      const table = { isTarget: written, name: foldIdentifier(statement.name) };
      const own = { ...table, name: foldIdentifier(statement.alias ?? statement.name) };
      // RETURNING reaches the table by its name, whatever its alias.
      const returned =
        returning === undefined
          ? {}
          : {
              returning: (
                walk({ returning, with: statement.with }, [[table]]) as { returning: unknown }
              ).returning,
            };
      if (body._tag === "Delete") {
        return { ...(walk(body, [[own]]) as typeof body), ...returned } as Statement;
      }
      if (body._tag === "Update") {
        const levels = [[own, ...sources(rename, body.from, new Set())]];
        const next = walk(body, levels) as typeof body;
        return {
          ...next,
          ...(written
            ? { assignments: next.assignments.map((item) => renameAssigned(item, name)) }
            : {}),
          ...returned,
        } as Statement;
      }
      const { upsert, ...rest } = body;
      const next = walk(rest, []) as typeof rest;
      // `excluded` names the row proposed for insertion, which has the target's columns.
      const upserts = upsert?.map((clause) => {
        const done = walk(clause, [[own, { ...own, name: "excluded" }]]) as typeof clause;
        return written ? renameUpsertColumns(done, name) : done;
      });
      return {
        ...(written && next.columns ? { ...next, columns: next.columns.map(name) } : next),
        ...(upserts === undefined ? {} : { upsert: upserts }),
        ...returned,
      } as Statement;
    }
    default:
      return statement;
  }
};

/**
 * `statement` with the names that denote the object `diagnostic` misses renamed to `to`;
 * `undefined` when the failure's kind cannot be retargeted. A statement that names the object in
 * no place that the walk reaches is returned unchanged.
 */
export const retargetStatement = (
  statement: Statement,
  diagnostic: DiffDiagnostic,
  to: string,
): Statement | undefined => {
  const table = diagnostic.missing?.table ?? diagnostic.table;
  const missing: Missing = {
    name: foldIdentifier(table.name),
    schema: foldIdentifier(table.catalog ?? "main"),
  };
  const column = diagnostic.missing?.column ?? diagnostic.column;
  switch (diagnostic.code) {
    case "UndeclaredColumn":
      return column === undefined
        ? undefined
        : renameColumn(statement, { from: foldIdentifier(column), table: missing, to });
    case "UndeclaredIndex":
      return statement._tag === "DropIndex"
        ? denotes(missing, statement.name, statement.schema)
          ? { ...statement, name: to }
          : statement
        : (renameHints(statement, missing.name, to) as Statement);
    case "UndeclaredTrigger":
      return statement._tag === "DropTrigger" && denotes(missing, statement.name, statement.schema)
        ? { ...statement, name: to }
        : statement;
    case "UndeclaredTable":
    case "UndeclaredView":
      return renameRelation(statement, missing, to);
    default:
      return undefined;
  }
};
