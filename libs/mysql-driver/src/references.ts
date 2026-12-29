// The external declarations of `extract` (ADR 0031 Decision 8, ADR 0065 Decision 11 i): the tables
// of unmanaged databases that the kept tables and views read, with the columns and keys they read.
import { Effect, Result } from "effect";

import type { Constraint, DatabaseSchema, DatabaseTable } from "@uncutsql/core";
import { compareCodePoints, isRecord, lowercaseAscii, stringList } from "@uncutsql/core/utils";
import type { FromItem, Query, QueryBody, SelectCore, TableReference } from "@uncutsql/mysql";

import { readConnectionIdentity } from "./connection.ts";
import type { MysqlSession } from "./connection.ts";
import type { MysqlExecutionError } from "./error.ts";
import { compareExternalTable } from "./externals.ts";
import type { ExternalCatalog, ExternalCheckOptions } from "./externals.ts";
import { nullableText, projectColumnType, query, text, unitKey } from "./inspect.ts";
import type { Refusal } from "./inspect.ts";
import { externalCheckOptions } from "./profile.ts";
import type { MysqlDriverProfile } from "./profile.ts";

/** What the units read of one table of an unmanaged database. */
interface TableUse {
  /** The folded names of the columns read. */
  readonly columns: Set<string>;
  readonly database: string;
  /** Whether a read cannot be attributed to columns, so that every column is read. */
  every: boolean;
  /** The folded referenced columns of each foreign key, by their JSON. */
  readonly keys: Map<string, readonly string[]>;
  readonly name: string;
}

export interface ExternalReferences {
  /** The external tables and views that cannot be declared, each with its unit. */
  readonly refusals: readonly Refusal[];
  /** The declarations of the others. */
  readonly tables: readonly DatabaseTable[];
}

const coresOf = (body: QueryBody): readonly SelectCore[] =>
  body._tag === "CompoundSelect" ? [...coresOf(body.left), ...coresOf(body.right)] : [body];

const itemsOf = (item: FromItem): readonly TableReference[] =>
  item._tag === "Join" ? [...itemsOf(item.left), item.right] : [item];

/** Every node of `value` that reads columns: references, `*` and joins with `USING`. */
const readingNodes = (value: unknown): readonly Readonly<Record<string, unknown>>[] => {
  if (Array.isArray(value)) {
    return value.flatMap(readingNodes);
  }
  if (!isRecord(value)) {
    return [];
  }
  const tag = value["_tag"];
  return [
    ...(tag === "ColumnReference" || tag === "AllColumns" || value["using"] !== undefined
      ? [value]
      : []),
    ...Object.values(value).flatMap(readingNodes),
  ];
};

/**
 * Attributes what `node` reads to the items of its `FROM`, by alias or table name. An unqualified
 * reference, a `*`, a `USING` list or an unknown qualifier reads every column of every item it
 * can name.
 */
const attribute = (
  node: Readonly<Record<string, unknown>>,
  items: readonly TableReference[],
  useOf: (item: TableReference) => TableUse | undefined,
): void => {
  const { column, database, table } = node as {
    readonly column?: string;
    readonly database?: string;
    readonly table?: string;
  };
  const named =
    node["using"] !== undefined || table === undefined
      ? []
      : items.filter((item) =>
          database === undefined
            ? (item.alias ?? item.table) === table
            : item.alias === undefined && item.database === database && item.table === table,
        );
  for (const item of named.length ? named : items) {
    const use = useOf(item);
    if (use === undefined) {
      continue;
    }
    if (node["_tag"] === "ColumnReference" && named.length) {
      use.columns.add(lowercaseAscii(column!));
    } else {
      use.every = true;
    }
  }
};

/** What the foreign keys and view queries of `model` read outside the `managed` databases. */
const tableUses = (
  database: string,
  managed: ReadonlySet<string>,
  model: DatabaseSchema,
): ReadonlyMap<string, TableUse> => {
  const uses = new Map<string, TableUse>();
  const use = (owner: string, name: string): TableUse | undefined => {
    if (managed.has(owner)) {
      return undefined;
    }
    const unit = unitKey("relation", owner, name);
    const found = uses.get(unit) ?? {
      columns: new Set<string>(),
      database: owner,
      every: false,
      keys: new Map<string, readonly string[]>(),
      name,
    };
    uses.set(unit, found);
    return found;
  };
  for (const { constraints } of model.tables) {
    for (const { kind, properties } of constraints) {
      if (kind !== "ForeignKey") {
        continue;
      }
      const found = use(String(properties["database"] ?? database), String(properties["table"]));
      if (found !== undefined) {
        const key = stringList(properties["referencedColumns"]).map(lowercaseAscii);
        key.forEach((column) => found.columns.add(column));
        found.keys.set(JSON.stringify(key), key);
      }
    }
  }
  const itemUse = (item: TableReference) => use(item.database ?? database, item.table);
  for (const view of model.views ?? []) {
    const { body, orderBy } = view.query as unknown as Query;
    for (const core of coresOf(body)) {
      const items = core.from === undefined ? [] : itemsOf(core.from);
      // A table read without any column is declared too.
      items.forEach(itemUse);
      // The `ORDER BY` of a compound query names its result columns, not those of a table.
      const ordering = body._tag === "SelectCore" ? orderBy : undefined;
      for (const node of readingNodes([core, ordering])) {
        attribute(node, items, itemUse);
      }
    }
  }
  return uses;
};

/**
 * The declaration of a table that `use` reads, or why it cannot be declared. The declaration
 * passes the apply-time check against the same catalog rows.
 */
const declaration = (
  use: TableUse,
  catalog: ExternalCatalog,
  options: ExternalCheckOptions,
): Result.Result<DatabaseTable, string> => {
  const identity = { name: use.name, schema: use.database };
  const empty: DatabaseTable = {
    columns: [],
    constraints: [],
    identity,
    name: use.name,
    options: {},
  };
  const check = (table: DatabaseTable): string | undefined =>
    compareExternalTable(table, catalog, options)
      .map(({ external, message }) => message.slice(external.label.length + 1))
      .join("; ") || undefined;
  // The refusals of the whole table come first.
  const whole = check(empty);
  if (whole !== undefined) {
    return Result.fail(whole);
  }
  const columns: DatabaseTable["columns"][number][] = [];
  for (const row of catalog.columns) {
    const name = text(row["name"]);
    const key = lowercaseAscii(name);
    if (!use.every && !use.columns.has(key)) {
      continue;
    }
    const type = text(row["type"]);
    const parsed = options.parseColumnType(type);
    if (parsed === undefined) {
      return Result.fail(`column ${name} has the unsupported type ${type}`);
    }
    if (stringList(parsed["values"]).some((value) => value.includes("?"))) {
      return Result.fail(
        `a member of column ${name} holds "?", which may stand for a character outside the Basic Multilingual Plane`,
      );
    }
    columns.push({
      constraints: text(row["nullable"]) === "NO" ? [{ kind: "NotNull", properties: {} }] : [],
      dataType: projectColumnType(
        parsed,
        nullableText(row["charset"]),
        nullableText(row["collation"]),
      ),
      key,
      name,
    });
  }
  const primary = JSON.stringify(
    catalog.statistics
      .filter((row) => text(row["name"]) === "PRIMARY")
      .toSorted((left, right) => Number(left["position"]) - Number(right["position"]))
      .map((row) => lowercaseAscii(text(row["col"]))),
  );
  // The primary key first, then the unique keys in the order of their columns.
  const constraints = [...use.keys]
    .toSorted(
      ([left], [right]) =>
        Number(right === primary) - Number(left === primary) || compareCodePoints(left, right),
    )
    .map(([json, key]): Constraint => ({
      kind: json === primary ? "PrimaryKey" : "Unique",
      properties: { columns: [...key] },
    }));
  const table = { ...empty, columns, constraints };
  const mismatch = check(table);
  return mismatch === undefined ? Result.succeed(table) : Result.fail(mismatch);
};

/**
 * The declarations of the tables outside the `managed` databases that the tables and views of
 * `model` read, and the refusals of those that cannot be declared. `database` is the connection
 * database and `model` the kept units with their view queries restored. Must run in the
 * transaction of the inspection.
 */
export const externalReferences = (
  session: MysqlSession,
  profile: MysqlDriverProfile,
  database: string,
  managed: ReadonlySet<string>,
  model: DatabaseSchema,
): Effect.Effect<ExternalReferences, MysqlExecutionError> =>
  Effect.gen(function* () {
    const uses = tableUses(database, managed, model);
    const refusals: Refusal[] = [];
    const tables: DatabaseTable[] = [];
    if (!uses.size) {
      return { refusals, tables };
    }
    const options = externalCheckOptions(profile, yield* readConnectionIdentity(session));
    const relations =
      options === undefined
        ? []
        : yield* query(session, options.queries.tables(), "Read the external tables");
    for (const [unit, use] of uses) {
      const name = `${use.database}.${use.name}`;
      const refuse = (kind: "table" | "view", detail?: string) =>
        refusals.push({
          ...(detail === undefined ? {} : { detail }),
          kind: `external ${kind}`,
          name,
          unit,
        });
      if (profile.systemDatabases.includes(use.database.toLowerCase())) {
        refuse("table", "a table of a system database");
        continue;
      }
      const table = relations.find(
        (row) => text(row["db"]) === use.database && text(row["name"]) === use.name,
      );
      if (text(table?.["type"]) === "VIEW") {
        refuse("view");
        continue;
      }
      if (options === undefined) {
        refuse("table");
        continue;
      }
      // The catalog's collation can also return the rows of case variants.
      const rows = (statement: string, what: string) =>
        Effect.map(query(session, statement, `Read ${what} of external table ${name}`), (found) =>
          found.filter((row) => text(row["db"]) === use.database && text(row["tbl"]) === use.name),
        );
      const catalog: ExternalCatalog = {
        columns: yield* rows(options.queries.columns(use.database, use.name), "the columns"),
        statistics: yield* rows(options.queries.statistics(use.database, use.name), "the keys"),
        table,
      };
      const declared = declaration(use, catalog, options);
      if (Result.isFailure(declared)) {
        refuse("table", declared.failure);
      } else {
        tables.push(declared.success);
      }
    }
    return { refusals, tables };
  });
