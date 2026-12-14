import { Data } from "effect";

import type {
  DatabaseSchema,
  DatabaseTable,
  SemanticColumn,
  SemanticDatabaseSchema,
  SemanticFact,
  SemanticValueDomain,
  TableIdentity,
} from "@uncutsql/core";

/**
 * What a column holds, as the graph reads and writes it. It decides the TypeScript type of the
 * column and how a value is decoded and checked at execution.
 */
export type GraphColumnType =
  | "binary"
  | "boolean"
  | "date"
  | "decimal"
  | "integer"
  | "json"
  | "opaque"
  | "real"
  | "text"
  | "time"
  | "timestamp";

/**
 * The JavaScript value a column is read and written as, from a @uncutsql/typescript profile.
 * Absent: the value as JSON gives it (`number`, `string`, `boolean`, ...).
 */
export interface GraphRead {
  readonly as: "bigint" | "binary" | "boolean" | "date" | "number" | "string";
  /** A brand identity: the value is `Brand<T, identity>` in the types. */
  readonly brand?: string;
  /** The only values the column holds (an enum), as a union of literals in the types. */
  readonly literals?: readonly (number | string)[];
}

export interface GraphColumn {
  /** Whether an insert must, may or cannot write the column (NOT NULL without default, default, generated). */
  readonly insert: "forbidden" | "optional" | "required";
  readonly nullable: boolean;
  /** The representation a profile gives the column. */
  readonly read?: GraphRead;
  readonly type: GraphColumnType;
  /** Whether an update can write the column (false for generated columns). */
  readonly update: boolean;
  /**
   * An integer column that may hold values beyond 2^53: they travel as text and are checked when
   * decoded, never rounded silently.
   */
  readonly wide?: true;
}

export interface GraphRelation {
  readonly cardinality: "many" | "one";
  /**
   * Which side holds the foreign key: the table of the relation (`local`, the side named after the
   * constraint), or the target (`target`, the reverse side).
   */
  readonly foreignKey: "local" | "target";
  /** A `one` relation is nullable when the row may have no match (nullable foreign key, reverse side). */
  readonly nullable: boolean;
  /** Column pairs `[local, target]`: the target rows are those whose target columns equal the local ones. */
  readonly on: readonly (readonly [string, string])[];
  readonly table: string;
}

export interface GraphTable {
  readonly columns: { readonly [name: string]: GraphColumn };
  /** The primary key first, then the unique keys, each as column names. */
  readonly keys: readonly (readonly string[])[];
  /**
   * The SQL name of the table, when the graph names it otherwise: a name that several namespaces
   * hold is qualified in the graph (`audit.users`).
   */
  readonly name?: string;
  readonly relations: { readonly [name: string]: GraphRelation };
  /** The namespace that holds the table, when the dialect has one. */
  readonly schema?: string;
}

/** The dialects the graph compiles for. */
export type SqlDialect = "postgresql" | "sqlite";

/** The schema the graph grammar checks and compiles against. Keys are SQL names. */
export interface GraphSchema {
  /** The dialect whose SQL the schema is replayed from. */
  readonly dialect: SqlDialect;
  readonly tables: { readonly [name: string]: GraphTable };
}

export interface GraphSchemaDiagnostic {
  readonly message: string;
  readonly severity: "error" | "warning";
}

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

const columnOf = (column: SemanticColumn): GraphColumn => {
  // Unknown facts are read the cautious way: a column may be NULL, may have to be written, may
  // be written. The database stays the judge of what is left unknown.
  const allowed = known(column.insert.allowed) ?? true;
  const omission = known(column.insert.omission) ?? "required";
  const domain = known(column.type.declared);
  return {
    insert: allowed ? (omission === "allowed" ? "optional" : "required") : "forbidden",
    nullable: known(column.readNullable) ?? true,
    type: typeOfDomain(domain),
    update: known(column.update.allowed) ?? true,
    ...(domain?.kind === "integer" && !safeBounds(domain.minimum, domain.maximum)
      ? { wide: true as const }
      : {}),
  };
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

/** The names of the foreign key constraints, by their local column keys, from the structural model. */
const constraintNames = (table: DatabaseTable): Map<string, string> => {
  const keyOf = (name: string) =>
    table.columns.find((column) => column.name === name)?.key ??
    table.columns.find((column) => column.name.toLowerCase() === name.toLowerCase())?.key ??
    name;
  const names = new Map<string, string>();
  for (const constraint of table.constraints) {
    const { columns, name } = constraint.properties;
    if (constraint.kind === "ForeignKey" && typeof name === "string" && Array.isArray(columns)) {
      names.set(JSON.stringify(columns.map((column) => keyOf(String(column)))), name);
    }
  }
  for (const column of table.columns) {
    for (const constraint of column.constraints) {
      const { name } = constraint.properties;
      if (constraint.kind === "References" && typeof name === "string") {
        names.set(JSON.stringify([column.key]), name);
      }
    }
  }
  return names;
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
 * The graph schema of a database: its columns and keys from the semantic model, and a relation
 * for each side of each foreign key. The side that holds the key is named after the constraint
 * (`CONSTRAINT author FOREIGN KEY (user_id) ...` gives `author`), or after its column without its
 * `_id` suffix; the other side is named after the table that holds the key. A table is named by
 * its SQL name, or by its namespace and its name (`audit.users`) when several namespaces hold that
 * name. Views and unresolved relations are left out with a warning.
 */
export const graphSchemaOf = (
  dialect: SqlDialect,
  structural: DatabaseSchema,
  semantic: SemanticDatabaseSchema,
): { readonly diagnostics: readonly GraphSchemaDiagnostic[]; readonly schema: GraphSchema } => {
  const diagnostics: GraphSchemaDiagnostic[] = [];
  const resolved = semantic.relations.flatMap((relation) => {
    if (relation.status !== "resolved" || relation.kind !== "table") {
      diagnostics.push({
        message: `'${relation.name}' is left out: only resolved tables are part of the graph`,
        severity: "warning",
      });
      return [];
    }
    return [relation];
  });
  // A name several namespaces hold is qualified by each one's namespace.
  const shared = groupBy(resolved, (relation) => relation.name);
  const graphName = (relation: (typeof resolved)[number]) =>
    (shared.get(relation.name)?.length ?? 0) > 1 && relation.identity.schema !== undefined
      ? `${relation.identity.schema}.${relation.name}`
      : relation.name;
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

  for (const relation of resolved) {
    const tableName = graphName(relation);
    if (tables[tableName] !== undefined) {
      diagnostics.push({
        message: `'${tableName}' names two tables: the graph keeps the first one`,
        severity: "warning",
      });
      continue;
    }
    const nameOfKey = (key: string) =>
      relation.columns.find((column) => column.identity.key === key)?.name ?? key;
    const columns = Object.fromEntries(
      relation.columns.map((column) => [column.name, columnOf(column)]),
    );
    const keys = [...relation.keys]
      .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "primary" ? -1 : 1))
      .map((key) => key.columns.map(nameOfKey));
    tables[tableName] = {
      columns,
      keys,
      ...(tableName === relation.name ? {} : { name: relation.name }),
      relations: {},
      ...(relation.identity.schema === undefined ? {} : { schema: relation.identity.schema }),
    };

    const table = structural.tables.find((candidate) =>
      sameTable(candidate.identity, relation.identity),
    );
    const names = table === undefined ? new Map<string, string>() : constraintNames(table);

    for (const foreignKey of relation.foreignKeys) {
      if (foreignKey.target.status !== "resolved") {
        diagnostics.push({
          message: `a foreign key of '${tableName}' references '${foreignKey.target.name}', which is not resolved: its relations are left out`,
          severity: "warning",
        });
        continue;
      }
      const targetName = nameOfIdentity(foreignKey.target.table);
      const target = resolved.find((candidate) =>
        sameTable(candidate.identity, foreignKey.target.table),
      );
      if (targetName === undefined || target === undefined) {
        continue;
      }
      const local = foreignKey.columns.map(nameOfKey);
      const remote = foreignKey.target.columns.map(
        (key) => target.columns.find((column) => column.identity.key === key)?.name ?? key,
      );
      const nullable = local.some((name) => columns[name]?.nullable !== false);
      const forward =
        names.get(JSON.stringify(foreignKey.columns)) ??
        (local.length === 1 ? stripKey(local[0]!) : undefined) ??
        targetName;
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
        name: relation.name,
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

  return { diagnostics, schema: { dialect, tables } };
};

/** The dialect cannot give the semantic facts the graph schema is made of. */
export class GraphSchemaError extends Data.TaggedError("GraphSchemaError")<{
  readonly message: string;
}> {}
