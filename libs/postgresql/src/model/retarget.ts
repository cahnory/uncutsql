// The names of one statement that denote a missing object, renamed (ADR 0037 Decision 3). The walk
// reads the statement as written, so an absent schema is `public`.
import { tableKey } from "@uncutsql/core";
import type { DiffDiagnostic, TableIdentity } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import { functionItemName } from "../codecs/query/from.ts";
import type { JsonTable, TableFunction, XmlTable } from "../codecs/query/types.ts";
import type { Statement } from "../codecs/schema.ts";
import { relationIdentity } from "./identity.ts";
import { fromOperands, renameLocked } from "./query-nodes.ts";

type Record_ = Readonly<Record<string, unknown>>;

/** A relation that expressions read columns from, by the name that qualifies them. */
interface Source {
  readonly aliased: boolean;
  readonly isTarget: boolean;
  readonly name: string;
}

interface Scope {
  readonly ctes: ReadonlySet<string>;
  /** Innermost first. */
  readonly levels: readonly (readonly Source[])[];
}

interface Rename {
  /** The column to rename; absent to rename the table. */
  readonly column?: string;
  /** `tableKey` of the missing relation, or of the one that misses the column. */
  readonly relation: string;
  readonly table: TableIdentity;
  readonly to: string;
}

/** Whether a written `[schema.]name` is the relation of the rename. */
const denotes = (rename: Rename, schema: unknown, name: unknown): boolean =>
  typeof name === "string" &&
  tableKey(relationIdentity(schema as string | undefined, name)) === rename.relation;

const sources = (rename: Rename, item: unknown, ctes: ReadonlySet<string>): readonly Source[] => {
  if (!isRecord(item)) {
    return [];
  }
  const operands = fromOperands(item);
  if (operands !== undefined) {
    return operands.flatMap((operand) => sources(rename, operand, ctes));
  }
  const { alias, schema, table } = item as { alias?: string; schema?: string; table: string };
  if (item["_tag"] === "DerivedTable") {
    return [{ aliased: true, isTarget: false, name: alias ?? "" }];
  }
  if (
    item["_tag"] === "TableFunction" ||
    item["_tag"] === "JsonTable" ||
    item["_tag"] === "XmlTable"
  ) {
    const name = functionItemName(item as unknown as JsonTable | TableFunction | XmlTable);
    return [{ aliased: true, isTarget: false, name }];
  }
  return [
    {
      aliased: alias !== undefined,
      isTarget: !(schema === undefined && ctes.has(table)) && denotes(rename, schema, table),
      name: alias ?? table,
    },
  ];
};

const columnReference = (rename: Rename, reference: Record_, scope: Scope): Record_ => {
  const qualifier = reference["table"] as string | undefined;
  const schema = reference["schema"] as string | undefined;
  // The innermost level that can hold the name decides; without a catalog, an outer table is not
  // reached past another one.
  const level = scope.levels.find((items) =>
    qualifier === undefined ? items.length > 0 : items.some((item) => item.name === qualifier),
  );
  const found = level?.find(
    (item) => item.isTarget && (qualifier === undefined || item.name === qualifier),
  );
  if (found === undefined || (schema !== undefined && schema !== rename.table.schema)) {
    return reference;
  }
  if (rename.column === undefined) {
    return qualifier === undefined || found.aliased
      ? reference
      : { ...reference, table: rename.to };
  }
  return reference["column"] === rename.column ? { ...reference, column: rename.to } : reference;
};

const walk = (rename: Rename, value: unknown, scope: Scope): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => walk(rename, item, scope));
  }
  if (!isRecord(value)) {
    return value;
  }
  let inner = scope;
  switch (value["_tag"]) {
    case "ColumnReference":
      return columnReference(rename, value, scope);
    case "TableReference":
      return rename.column === undefined &&
        !(value["schema"] === undefined && scope.ctes.has(value["table"] as string)) &&
        denotes(rename, value["schema"], value["table"])
        ? { ...value, table: rename.to }
        : value;
    case "Query": {
      const ctes = new Set([
        ...scope.ctes,
        ...((value["with"] ?? []) as readonly Record_[]).map((cte) => cte["name"] as string),
      ]);
      inner = { ctes, levels: scope.levels };
      const body = value["body"] as Record_;
      const from =
        body["_tag"] === "SelectCore"
          ? body["from"]
          : body["_tag"] === "TableBody"
            ? body["relation"]
            : undefined;
      const core =
        from === undefined
          ? inner
          : { ctes, levels: [sources(rename, from, ctes), ...scope.levels] };
      const locked =
        rename.column === undefined &&
        core.levels[0]?.some((source) => source.isTarget && !source.aliased);
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          key === "locking" && locked
            ? renameLocked(item, rename.table.name, rename.to)
            : walk(rename, item, key === "orderBy" ? core : inner),
        ]),
      );
    }
    case "SelectCore":
      inner = {
        ctes: scope.ctes,
        levels: [sources(rename, value["from"], scope.ctes), ...scope.levels],
      };
      break;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, walk(rename, item, inner)]),
  );
};

/** `statement` with the missing table or column renamed wherever the walk finds it. */
const retargetRelation = (statement: Statement, rename: Rename): Statement => {
  const column = rename.column !== undefined;
  const relationName = (schema: unknown, name: string) =>
    !column && denotes(rename, schema, name) ? rename.to : name;
  const columnName = (own: boolean, name: string) =>
    own && name === rename.column ? rename.to : name;
  const columnNames = (own: boolean, names: readonly string[]) =>
    names.map((name) => columnName(own, name));
  /** The scope of an expression of one relation, such as a CHECK or an index predicate. */
  const of = (schema: string | undefined, name: string, ...extra: readonly string[]): Scope => ({
    ctes: new Set(),
    levels: [
      [name, ...extra].map((item) => ({
        aliased: item !== name,
        isTarget: denotes(rename, schema, name),
        name: item,
      })),
    ],
  });
  const rewrite = <A>(node: A, scope: Scope = { ctes: new Set(), levels: [] }): A =>
    walk(rename, node, scope) as A;

  /** A column or table constraint of the table `schema.name`: its columns and what it references. */
  const constraint = (item: Record_, schema: string | undefined, name: string): Record_ => {
    const own = denotes(rename, schema, name);
    const next: Record<string, unknown> = { ...rewrite(item, of(schema, name)) };
    if (item["_tag"] === "References" || item["_tag"] === "ForeignKey") {
      const parent = denotes(rename, item["schema"], item["table"]);
      next["table"] = relationName(item["schema"], item["table"] as string);
      if (typeof item["column"] === "string") {
        next["column"] = columnName(parent, item["column"]);
      }
      if (item["referencedColumns"] !== undefined) {
        next["referencedColumns"] = columnNames(
          parent,
          item["referencedColumns"] as readonly string[],
        );
      }
    }
    for (const key of ["columns", "include", "onDeleteColumns"]) {
      if (item[key] !== undefined) {
        next[key] = columnNames(own, item[key] as readonly string[]);
      }
    }
    return next;
  };
  const columnDefinition = <A>(item: A, schema: string | undefined, name: string): A => {
    const definition = item as { readonly constraints?: readonly Record_[] };
    return definition.constraints === undefined
      ? item
      : ({
          ...definition,
          constraints: definition.constraints.map((entry) => constraint(entry, schema, name)),
        } as A);
  };

  const node = statement as unknown as Record_;
  const result = (changes: object) => ({ ...node, ...changes }) as unknown as Statement;
  switch (statement._tag) {
    case "AlterTable": {
      const { schema, table } = statement;
      const own = denotes(rename, schema, table);
      const actions = statement.actions.map((item) => {
        const action = item as unknown as Record_;
        const next: Record<string, unknown> = { ...rewrite(action, of(schema, table)) };
        if (typeof action["column"] === "string") {
          next["column"] = columnName(own, action["column"]);
        }
        if (action["_tag"] === "AddColumn") {
          next["column"] = columnDefinition(action["column"], schema, table);
        }
        if (action["_tag"] === "AddConstraint") {
          next["constraint"] = constraint(action["constraint"] as Record_, schema, table);
        }
        if (action["_tag"] === "Inherit" || action["_tag"] === "NoInherit") {
          const parent = action["parent"] as { readonly name: string; readonly schema?: string };
          next["parent"] = { ...parent, name: relationName(parent.schema, parent.name) };
        }
        if (action["_tag"] === "AttachPartition" || action["_tag"] === "DetachPartition") {
          const partition = action["partition"] as {
            readonly name: string;
            readonly schema?: string;
          };
          next["partition"] = {
            ...partition,
            name: relationName(partition.schema, partition.name),
          };
        }
        return next;
      });
      return result({ actions, table: relationName(schema, table) });
    }
    case "CommentOn":
    case "SecurityLabel": {
      const target = statement.target as unknown as Record_;
      const kind = target["kind"];
      if (kind === "TABLE" || kind === "VIEW") {
        return result({
          target: {
            ...target,
            name: relationName(target["schema"], target["name"] as string),
          },
        });
      }
      return kind === "COLUMN" || kind === "CONSTRAINT" || kind === "TRIGGER"
        ? result({
            target: {
              ...target,
              ...(kind === "COLUMN"
                ? {
                    column: columnName(
                      denotes(rename, target["schema"], target["table"]),
                      target["column"] as string,
                    ),
                  }
                : {}),
              table: relationName(target["schema"], target["table"] as string),
            },
          })
        : statement;
    }
    case "CreateIndex": {
      const { include, schema, table, terms, where } = statement;
      const scope = of(schema, table);
      return result({
        table: relationName(schema, table),
        terms: rewrite(terms, scope),
        ...(include === undefined
          ? {}
          : { include: columnNames(denotes(rename, schema, table), include) }),
        ...(where === undefined ? {} : { where: rewrite(where, scope) }),
      });
    }
    case "CreateForeignTable":
    case "CreateTable": {
      const { inherits, name, schema } = statement;
      const likeSource = (source: { readonly name: string; readonly schema?: string }) => ({
        ...source,
        name: relationName(source.schema, source.name),
      });
      return result({
        elements: (node["elements"] as readonly Record_[]).map((item) =>
          item["_tag"] === "Like"
            ? { ...item, source: likeSource(item["source"] as { name: string; schema?: string }) }
            : "constraints" in item
              ? columnDefinition(item, schema, name)
              : constraint(item, schema, name),
        ),
        ...(inherits === undefined
          ? {}
          : {
              inherits: inherits.map((parent) => ({
                ...parent,
                name: relationName(parent.schema, parent.name),
              })),
            }),
      });
    }
    case "CreateTrigger": {
      const { schema, table, when } = statement;
      const own = denotes(rename, schema, table);
      return result({
        events: statement.events.map((event) =>
          event.kind === "UPDATE" && event.columns !== undefined
            ? { ...event, columns: columnNames(own, event.columns) }
            : event,
        ),
        ...(statement.from === undefined
          ? {}
          : {
              from: {
                ...statement.from,
                name: relationName(statement.from.schema, statement.from.name),
              },
            }),
        table: relationName(schema, table),
        ...(when === undefined ? {} : { when: rewrite(when, of(schema, table, "old", "new")) }),
      });
    }
    case "CreateTableAs":
      return result({
        name: relationName(statement.schema, statement.name),
        query: rewrite(statement.query),
      });
    case "CreateView":
    case "QueryStatement":
      return result({ query: rewrite(statement.query) });
    case "DropForeignTable":
    case "DropTable":
      return result({
        tables: statement.tables.map((item) => ({
          ...item,
          name: relationName(item.schema, item.name),
        })),
      });
    case "AlterTriggerDependsOn":
    case "AlterTriggerRename":
    case "DropTrigger":
    case "LockTable":
      return result({
        [statement._tag === "LockTable" ? "name" : "table"]: relationName(
          statement.schema,
          statement._tag === "LockTable" ? statement.name : statement.table,
        ),
      });
    case "AlterMaterializedView":
    case "AlterMaterializedViewDependsOn":
    case "AlterView":
      return result({ name: relationName(statement.schema, statement.name) });
    case "DropView":
      return result({
        views: statement.views.map((item) => ({
          ...item,
          name: relationName(item.schema, item.name),
        })),
      });
    case "Insert": {
      const own = denotes(rename, statement.schema, statement.name);
      // The CTEs of the statement's `WITH` hide the relations of their names.
      const scope: Scope = {
        ctes: new Set((statement.with ?? []).map((cte) => cte.name)),
        levels: [],
      };
      return result({
        name: relationName(statement.schema, statement.name),
        ...(statement.with === undefined ? {} : { with: rewrite(statement.with, scope) }),
        ...(statement.query === undefined ? {} : { query: rewrite(statement.query, scope) }),
        ...(statement.columns === undefined
          ? {}
          : {
              columns: statement.columns.map((item) => ({
                ...item,
                column: columnNames(own, [item.column])[0]!,
              })),
            }),
      });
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
  const relation = tableKey(table);
  switch (diagnostic.code) {
    case "UndeclaredColumn": {
      const column = diagnostic.missing?.column ?? diagnostic.column;
      return column === undefined
        ? undefined
        : retargetRelation(statement, { column, relation, table, to });
    }
    case "UndeclaredIndex":
      return statement._tag === "DropIndex"
        ? {
            ...statement,
            indexes: statement.indexes.map((item) =>
              tableKey(relationIdentity(item.schema, item.name)) === relation
                ? { ...item, name: to }
                : item,
            ),
          }
        : statement;
    case "UndeclaredTrigger":
      // The diagnostic is on the table; `DROP TRIGGER` names one trigger.
      return statement._tag === "DropTrigger" ||
        statement._tag === "AlterTriggerDependsOn" ||
        statement._tag === "AlterTriggerRename"
        ? { ...statement, name: to }
        : statement;
    case "UndeclaredTable":
    case "UndeclaredView":
      return retargetRelation(statement, { relation, table, to });
    default:
      return undefined;
  }
};
