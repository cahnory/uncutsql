import { Data } from "effect";

import type { SemanticFact, SemanticValueDomain, TableIdentity } from "@uncutsql/core";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptHiddenColumn,
  TypeScriptNamedType,
  TypeScriptTable,
  TypeScriptValueType,
} from "@uncutsql/typescript";

import type {
  DerivedGraphSchema,
  GraphColumn,
  GraphColumnType,
  GraphRelation,
  GraphSchemaDiagnostic,
  GraphTypes,
} from "./graph.ts";
import { sqlDialects } from "./graph.ts";
import { readOf } from "./profile.ts";

const known = <T>(fact: SemanticFact<T>): T | undefined =>
  fact.status === "known" ? fact.value : undefined;

const typeOfDomain = (domain: SemanticValueDomain | null | undefined): GraphColumnType => {
  switch (domain?.kind) {
    case "binary":
    case "boolean":
    case "date":
    case "decimal":
    case "integer":
    case "json":
    case "real":
    case "text":
    case "time":
    case "timestamp":
      return domain.kind;
    default:
      return "opaque";
  }
};

/** Integer bounds a JavaScript number holds exactly; unknown bounds are not. */
const safeBounds = (minimum: string | undefined, maximum: string | undefined): boolean =>
  minimum !== undefined &&
  maximum !== undefined &&
  BigInt(minimum) >= BigInt(Number.MIN_SAFE_INTEGER) &&
  BigInt(maximum) <= BigInt(Number.MAX_SAFE_INTEGER);

/**
 * A column of the contract, as the graph reads and writes it: its writes and nullability from the
 * mapper's decisions, its type from its declared domain (ADR 0059), its read representation from
 * the mapper's `select` when the graph applies the profile. A hidden column is read only; without
 * a `select`, its type is opaque and it may be NULL.
 */
const columnOf = (
  table: string,
  column: TypeScriptColumn | TypeScriptHiddenColumn,
  named: ReadonlyMap<string, TypeScriptNamedType> | undefined,
  diagnostics: GraphSchemaDiagnostic[],
): GraphColumn => {
  const written = "insert" in column ? column : undefined;
  const { select } = column;
  const domain = known(column.database.declared);
  const type = typeOfDomain(domain);
  const base: GraphColumn = {
    ...(written === undefined ? { hidden: true as const } : {}),
    insert: written?.insert.allowed
      ? written.insert.omission === "allowed"
        ? "optional"
        : "required"
      : "forbidden",
    nullable:
      select === undefined ||
      (select.kind === "union" ? select.members : [select]).some((atom) => atom.kind === "null"),
    type,
    update: written?.update.allowed ?? false,
    ...(domain?.kind === "integer" && !safeBounds(domain.minimum, domain.maximum)
      ? { wide: true as const }
      : {}),
  };
  // A json value is the parsed JSON: no representation applies to it.
  if (named === undefined || select === undefined || type === "json") {
    return base;
  }
  const read = readOf(select, named);
  if (typeof read === "string") {
    diagnostics.push({
      message: `${table}.${column.propertyName}: the profile gives ${read}, which the graph cannot decode; it reads the column as the JSON value`,
      severity: "warning",
    });
    return base;
  }
  return read === undefined ? base : { ...base, read };
};

/** A value without its `null`: the graph says whether a column is nullable on its own. */
const present = (value: TypeScriptValueType): TypeScriptValueType => {
  if (value.kind !== "union") {
    return value;
  }
  const [first, second, ...rest] = value.members.filter((member) => member.kind !== "null");
  return second === undefined ? first! : { ...value, members: [first!, second, ...rest] };
};

const groupBy = <T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return groups;
};

const sameTable = (a: TableIdentity, b: TableIdentity) =>
  a.name === b.name &&
  (a.schema ?? "") === (b.schema ?? "") &&
  (a.catalog ?? "") === (b.catalog ?? "");

const stripKey = (name: string): string | undefined => {
  const match = /^(.+?)(?:_id|Id|ID)$/.exec(name);
  return match?.[1];
};

interface PendingRelation {
  /** For a reverse side, the name of the forward side of the same foreign key. */
  readonly forward?: string;
  readonly name: string;
  readonly origin: string;
  readonly relation: GraphRelation;
  readonly table: string;
}

/**
 * The graph schema of an application contract (`@uncutsql/typescript`, version 5): its columns,
 * keys and foreign keys, and the representations the mapper decided when `reads` is set. A
 * relation for each side of each foreign key: the side that holds the key is named after the
 * constraint (`CONSTRAINT author FOREIGN KEY (user_id) ...` gives `author`), or after its column
 * without its `_id` suffix; the other side is named after the table that holds the key. A table is
 * named by its SQL name, or by its namespace and its name (`audit.users`) when several namespaces
 * hold that name. Views and unresolved relations are left out with a warning. With `reads`, the
 * types of the columns read with a representation come with it (see GraphTypes).
 */
export const graphSchemaOf = (
  contract: TypeScriptApplicationSchema,
  options: { readonly reads: boolean },
): DerivedGraphSchema | GraphSchemaError => {
  const dialect = sqlDialects.find((known) => known === contract.dialect);
  if (dialect === undefined) {
    return new GraphSchemaError({
      message: `the graph compiles for ${sqlDialects.join(" and ")}, not for '${contract.dialect}'`,
    });
  }
  const diagnostics: GraphSchemaDiagnostic[] = [];
  const named = options.reads
    ? new Map(contract.namedTypes.map((type) => [type.id, type]))
    : undefined;
  const resolved = contract.relations.flatMap((relation): TypeScriptTable[] => {
    if (relation.status !== "mapped") {
      diagnostics.push({
        message: `'${relation.name}' is left out: only resolved tables are part of the graph`,
        severity: "warning",
      });
      return [];
    }
    return [relation];
  });
  // A name several namespaces hold is qualified by each one's namespace.
  const shared = groupBy(resolved, (relation) => relation.propertyName);
  const graphName = (relation: TypeScriptTable) =>
    (shared.get(relation.propertyName)?.length ?? 0) > 1 && relation.identity.schema !== undefined
      ? `${relation.identity.schema}.${relation.propertyName}`
      : relation.propertyName;
  const nameOfIdentity = (identity: TableIdentity) => {
    const found = resolved.find((relation) => sameTable(relation.identity, identity));
    return found === undefined ? undefined : graphName(found);
  };

  const tables: Record<
    string,
    {
      columns: Record<string, GraphColumn>;
      keys: string[][];
      name?: string;
      relations: Record<string, GraphRelation>;
      schema?: string;
    }
  > = {};
  const pending: PendingRelation[] = [];
  const typed: GraphTypes["columns"][number][] = [];

  for (const relation of resolved) {
    const tableName = graphName(relation);
    if (tables[tableName] !== undefined) {
      diagnostics.push({
        message: `'${tableName}' names two tables: the graph keeps the first one`,
        severity: "warning",
      });
      continue;
    }
    const all = [...relation.columns, ...(relation.hiddenColumns ?? [])];
    const columns = Object.fromEntries(
      all.map((column) => [column.propertyName, columnOf(tableName, column, named, diagnostics)]),
    );
    for (const column of all) {
      if (column.select !== undefined && columns[column.propertyName]?.read !== undefined) {
        typed.push({
          column: column.propertyName,
          table: tableName,
          value: present(column.select),
        });
      }
    }
    const keys = relation.keys.map((key) => [...key.columns]);
    tables[tableName] = {
      columns,
      keys,
      ...(tableName === relation.propertyName ? {} : { name: relation.propertyName }),
      relations: {},
      ...(relation.identity.schema === undefined ? {} : { schema: relation.identity.schema }),
    };

    for (const foreignKey of relation.foreignKeys) {
      const targetName = nameOfIdentity(foreignKey.target.table);
      if (targetName === undefined) {
        continue;
      }
      const local = foreignKey.columns;
      const remote = foreignKey.target.columns;
      const nullable = local.some((name) => columns[name]?.nullable !== false);
      const forward =
        foreignKey.name ?? (local.length === 1 ? stripKey(local[0]!) : undefined) ?? targetName;
      pending.push({
        name: forward,
        origin: `${tableName}(${local.join(", ")})`,
        relation: {
          cardinality: "one",
          foreignKey: "local",
          nullable,
          on: local.map((name, index) => [name, remote[index]!] as const),
          table: targetName,
        },
        table: tableName,
      });
      // The reverse side is a `one` relation when the foreign key is itself a key: at most one
      // row holds a given value.
      const unique = keys.some(
        (key) => key.length === local.length && key.every((name) => local.includes(name)),
      );
      pending.push({
        forward,
        name: relation.propertyName,
        origin: `${tableName}(${local.join(", ")})`,
        relation: {
          cardinality: unique ? "one" : "many",
          foreignKey: "target",
          nullable: unique,
          on: remote.map((name, index) => [name, local[index]!] as const),
          table: tableName,
        },
        table: targetName,
      });
    }
  }

  // Two relations of a table with the same name, or a relation named like a column, would make a
  // path ambiguous. A reverse side that collides is named after its table and its forward side
  // (`postsByEditor`); a forward side that still collides is left out: its constraint can name it.
  const capitalized = (name: string) => name.replace(/^./, (first) => first.toUpperCase());
  for (const [tableName, entries] of groupBy(pending, (entry) => entry.table)) {
    const table = tables[tableName]!;
    const counts = groupBy(entries, (entry) => entry.name);
    for (const entry of entries) {
      const collides = (counts.get(entry.name)?.length ?? 0) > 1 || entry.name in table.columns;
      const name =
        collides && entry.forward !== undefined
          ? `${entry.name}By${capitalized(entry.forward)}`
          : entry.name;
      if (name in table.relations || name in table.columns) {
        diagnostics.push({
          message: `'${tableName}': the relation from ${entry.origin} would be named '${name}', which is taken: name its foreign key constraint`,
          severity: "warning",
        });
        continue;
      }
      table.relations[name] = entry.relation;
    }
  }

  return {
    diagnostics,
    schema: { dialect, tables },
    types: { brand: contract.brand, columns: typed, namedTypes: contract.namedTypes },
  };
};

/** The dialect cannot give the semantic facts the graph schema is made of. */
export class GraphSchemaError extends Data.TaggedError("GraphSchemaError")<{
  readonly message: string;
}> {}
