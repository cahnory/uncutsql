// The check of external objects (ADR 0024 Decision 5): the declarations that the generated
// migrations rely on, compared with the live catalog without locking anything, and the report that
// attributes each mismatch to the migrations relying on it (ADR 0038 Decisions 2 and 3).
import { Effect } from "effect";

import { functionKey, tableKey } from "@uncutsql/core";
import type {
  DatabaseEnum,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseForeignData,
  DatabaseFunction,
  DatabasePublication,
  DatabaseSchema,
  DatabaseTable,
  MigrationSource,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
import type { DataType } from "@uncutsql/postgresql";

import type { PostgresSession } from "./connection.ts";
import { PostgresExecutionError } from "./error.ts";
import { byName, installedExtension } from "./extensions.ts";
import { catalogQuery, enumTypeOf, extensionTypeOf, literal, liveType } from "./inspect.ts";

const isEnum = (type: DataType) => "kind" in type && type.kind === "enum";

/** A name part of a message, quoted only when it would make `schema.name` ambiguous. */
const part = (name: string): string => (/[."]/.test(name) ? quoted(name) : name);

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const qualifierOf = ({ schema }: { readonly schema?: string }): string | undefined =>
  schema === "public" ? undefined : schema;

/**
 * A model data type as `format_type` writes it under `search_path = public`, with one `[]` per
 * dimension. An extension type is qualified outside `public`. An enum is written as
 * `enum schema.name`, which no other type's text equals.
 */
const formatType = (type: DataType): string => {
  const { dimensions = 0, modifiers, name } = type;
  const qualifier = qualifierOf(type);
  const arrays = "[]".repeat(dimensions);
  if (isEnum(type)) {
    return `enum ${part(type.schema!)}.${part(name)}${arrays}`;
  }
  const [, base = name, zone = ""] = /^(.*?)( with(?:out)? time zone)?$/.exec(name) ?? [];
  const suffix = modifiers === undefined ? "" : `(${modifiers.join(",")})`;
  const prefix = qualifier === undefined ? "" : `${part(qualifier)}.`;
  return `${prefix}${base}${suffix}${zone}${arrays}`;
};

/** A declared type as `to_regprocedure` and DDL read it under `search_path = public`. */
export const signatureType = (type: DataType): string => {
  if (isEnum(type)) {
    return `${quoted(type.schema!)}.${quoted(type.name)}${"[]".repeat(type.dimensions ?? 0)}`;
  }
  const { schema, ...unqualified } = type;
  return schema === undefined
    ? formatType(type)
    : `${quoted(schema)}.${formatType(unqualified as DataType)}`;
};

/** A live type in the text of {@link formatType}, or as `format_type` wrote it. */
const liveText = (
  formatted: string,
  dimensions: number,
  extension: unknown,
  enumeration: unknown,
): string => {
  const type = liveType(formatted, dimensions, extension, enumeration);
  return type === undefined ? formatted : formatType(type);
};

const sameColumns = (left: readonly string[], right: readonly string[]): boolean =>
  JSON.stringify(left.toSorted(compareCodePoints)) ===
  JSON.stringify(right.toSorted(compareCodePoints));

interface LiveColumn {
  readonly dimensions: number;
  readonly enumType: unknown;
  readonly extensionType: unknown;
  readonly name: string;
  readonly notNull: boolean;
  readonly type: string;
}

interface LiveKey {
  readonly columns: readonly string[];
  readonly primary: boolean;
  /** Whether a foreign key can target it. */
  readonly referenceable: boolean;
}

// A non-deferrable primary key or unique constraint has an immediate unique index.
const tableQuery = (schema: string, name: string): string => `
  SELECT c.relkind::text AS kind,
    (SELECT json_agg(json_build_object('name', a.attname,
        'type', format_type(a.atttypid, a.atttypmod), 'dimensions', a.attndims,
        'notNull', a.attnotnull, 'enumType', ${enumTypeOf("a.atttypid")},
        'extensionType', ${extensionTypeOf("a.atttypid")}))
      FROM pg_attribute a
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
    (SELECT json_agg(json_build_object('primary', x.indisprimary,
        'referenceable', x.indisvalid AND x.indimmediate AND NOT x.indisexclusion
          AND x.indpred IS NULL AND x.indexprs IS NULL,
        'columns', ARRAY(SELECT a.attname::text FROM generate_series(1, x.indnkeyatts) k(i)
          JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = x.indkey[k.i - 1])))
      FROM pg_index x WHERE x.indrelid = c.oid AND x.indisunique) AS keys
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = ${literal(schema)} AND c.relname = ${literal(name)}`;

/** What of an external a mismatch is about. */
type ExternalPart =
  | { readonly column: string; readonly kind: "column" }
  | { readonly columns: readonly string[]; readonly kind: "key"; readonly primary: boolean }
  /** A missing object, one of another kind, or any mismatch of a function, enum or extension. */
  | { readonly kind: "object" };

/** An external object: its identity among the externals of every kind, and its name in messages. */
interface ExternalObject {
  readonly key: string;
  readonly label: string;
}

interface ExternalMismatch {
  readonly external: ExternalObject;
  /** The whole mismatch, starting with the label of its external. */
  readonly message: string;
  readonly part: ExternalPart;
}

const enumObject = ({ identity, name }: DatabaseEnum): ExternalObject => ({
  key: `type ${tableKey(identity)}`,
  label: `type ${identity.schema}.${name}`,
});

const tableObject = ({ identity, name }: DatabaseTable): ExternalObject => ({
  key: `table ${tableKey(identity)}`,
  label: `table ${identity.schema}.${name}`,
});

const functionObject = (fn: DatabaseFunction): ExternalObject => {
  const signature = fn.signature as unknown as readonly DataType[];
  return {
    key: `function ${functionKey(fn)}`,
    label: `function ${fn.identity.schema}.${fn.name}(${signature.map(formatType).join(", ")})`,
  };
};

const extensionObject = ({ name }: DatabaseExtension): ExternalObject => ({
  key: `extension ${name}`,
  label: `extension ${name}`,
});

const publicationObject = ({ name }: DatabasePublication): ExternalObject => ({
  key: `publication ${name}`,
  label: `publication ${name}`,
});

/** A role, database or tablespace: a cluster object, declared by its name alone. */
type ClusterKind = "database" | "role" | "tablespace";

const clusterObject = (kind: ClusterKind, { name }: { readonly name: string }): ExternalObject => ({
  key: `${kind} ${name}`,
  label: `${kind} ${name}`,
});

type ExternalForeignData = Extract<
  DatabaseForeignData,
  { readonly kind: "foreignDataWrapper" | "server" }
>;

const foreignObject = ({ kind, name }: ExternalForeignData): ExternalObject => {
  const label = `${kind === "server" ? "server" : "foreign data wrapper"} ${name}`;
  return { key: label, label };
};

/** A mismatch of `external`, where `text` follows its label. */
const mismatchOf = (
  external: ExternalObject,
  text: string,
  part: ExternalPart = { kind: "object" },
): ExternalMismatch => ({ external, message: `${external.label} ${text}`, part });

const checkTable = (session: PostgresSession, table: DatabaseTable) =>
  Effect.gen(function* () {
    const schema = table.identity.schema!;
    const external = tableObject(table);
    const [row] = yield* catalogQuery(session, "external table", tableQuery(schema, table.name));
    if (row === undefined) {
      return [mismatchOf(external, "is missing")];
    }
    if (row["kind"] !== "r" && row["kind"] !== "p") {
      return [mismatchOf(external, "is not an ordinary or partitioned table")];
    }
    const columns = (row["columns"] ?? []) as readonly LiveColumn[];
    const keys = (row["keys"] ?? []) as readonly LiveKey[];
    const mismatches: ExternalMismatch[] = [];
    for (const column of table.columns) {
      const live = columns.find((item) => item.name === column.name);
      const add = (text: string) =>
        mismatches.push(
          mismatchOf(external, `column ${column.name} ${text}`, {
            column: column.name,
            kind: "column",
          }),
        );
      if (live === undefined) {
        add("is missing");
        continue;
      }
      const actual = liveText(live.type, live.dimensions, live.extensionType, live.enumType);
      const expected = formatType(column.dataType as unknown as DataType);
      if (actual !== expected) {
        add(`is ${actual}, declared ${expected}`);
      }
      if (!live.notNull && column.constraints.some((item) => item.kind === "NotNull")) {
        add("is nullable, declared NOT NULL");
      }
    }
    for (const constraint of table.constraints) {
      const declared = constraint.properties["columns"] as readonly string[];
      const primary = constraint.kind === "PrimaryKey";
      const found = keys.some(
        (key) => (primary ? key.primary : key.referenceable) && sameColumns(key.columns, declared),
      );
      if (!found) {
        mismatches.push(
          mismatchOf(
            external,
            `has no ${primary ? "primary" : "unique"} key on (${declared.join(", ")})`,
            { columns: declared, kind: "key", primary },
          ),
        );
      }
    }
    return mismatches;
  });

const checkFunction = (session: PostgresSession, fn: DatabaseFunction) =>
  Effect.gen(function* () {
    const schema = fn.identity.schema!;
    const signature = fn.signature as unknown as readonly DataType[];
    const external = functionObject(fn);
    const [row] = yield* catalogQuery(
      session,
      "external function",
      `SELECT p.prokind::text AS kind, p.provolatile::text AS volatility,
        p.proretset AS "returnsSet", pg_get_function_result(p.oid) AS result,
        ${enumTypeOf("p.prorettype")} AS "resultEnum",
        ${extensionTypeOf("p.prorettype")} AS "resultExtension"
      FROM pg_proc p
      WHERE p.oid = to_regprocedure(format('%I.%I(%s)', ${literal(schema)}, ${literal(fn.name)},
        ${literal(signature.map(signatureType).join(", "))}))::oid`,
    );
    if (row === undefined) {
      return [mismatchOf(external, "is missing")];
    }
    if (row["kind"] !== "f") {
      return [mismatchOf(external, "is not an ordinary function")];
    }
    const mismatches: ExternalMismatch[] = [];
    const returns = fn.definition["returns"] as unknown as {
      readonly setOf?: boolean;
      readonly type: DataType;
    };
    const setOf = returns.setOf === true;
    const expected = `${setOf ? "SETOF " : ""}${formatType(returns.type)}`;
    const result =
      row["resultEnum"] === null && row["resultExtension"] === null
        ? String(row["result"])
        : `${row["returnsSet"] === true ? "SETOF " : ""}${liveText(String(row["result"]).replace(/^SETOF /, ""), 0, row["resultExtension"], row["resultEnum"])}`;
    if (result !== expected || row["returnsSet"] !== setOf) {
      mismatches.push(mismatchOf(external, `returns ${result}, declared ${expected}`));
    }
    // Without a declared volatility, the live one is not compared.
    const volatility = fn.definition["volatility"];
    const names: Readonly<Record<string, string>> = { i: "immutable", s: "stable", v: "volatile" };
    const actual = names[String(row["volatility"])];
    if (volatility !== undefined && actual !== volatility) {
      mismatches.push(mismatchOf(external, `is ${actual}, declared ${String(volatility)}`));
    }
    return mismatches;
  });

const checkExtension = (session: PostgresSession, extension: DatabaseExtension) =>
  Effect.map(installedExtension(session, extension.name), (installed) => {
    const { schema, version } = extension;
    const external = extensionObject(extension);
    if (installed === undefined) {
      return [mismatchOf(external, "is missing")];
    }
    const mismatches: ExternalMismatch[] = [];
    if (installed.schema !== schema) {
      mismatches.push(mismatchOf(external, `is in schema ${installed.schema}, declared ${schema}`));
    }
    // Without a pinned version, the live one is not compared.
    if (version !== undefined && installed.version !== version) {
      mismatches.push(mismatchOf(external, `is version ${installed.version}, declared ${version}`));
    }
    return mismatches;
  });

/**
 * An external publication, wrapper or server exists by name; nothing else of it is declared or
 * compared (ADR 0073 Decision 17.2).
 */
const checkNamed = (
  session: PostgresSession,
  external: ExternalObject,
  catalog: "pg_foreign_data_wrapper" | "pg_foreign_server" | "pg_publication",
  column: "fdwname" | "pubname" | "srvname",
  name: string,
) =>
  Effect.map(
    catalogQuery(
      session,
      "external object",
      `SELECT 1 FROM ${catalog} WHERE ${column} = ${literal(name)}`,
    ),
    ([row]) => (row === undefined ? [mismatchOf(external, "is missing")] : []),
  );

const clusterCatalogs = {
  database: ["pg_database", "datname"],
  role: ["pg_roles", "rolname"],
  tablespace: ["pg_tablespace", "spcname"],
} as const;

/** An external role, database or tablespace exists by name; nothing else is compared. */
const checkCluster = (
  session: PostgresSession,
  kind: ClusterKind,
  item: { readonly name: string },
) => {
  const [catalog, column] = clusterCatalogs[kind];
  return Effect.map(
    catalogQuery(
      session,
      "external object",
      `SELECT 1 FROM ${catalog} WHERE ${column} = ${literal(item.name)}`,
    ),
    ([row]) => (row === undefined ? [mismatchOf(clusterObject(kind, item), "is missing")] : []),
  );
};

const checkPublication = (session: PostgresSession, item: DatabasePublication) =>
  checkNamed(session, publicationObject(item), "pg_publication", "pubname", item.name);

const checkForeignData = (session: PostgresSession, item: ExternalForeignData) =>
  item.kind === "server"
    ? checkNamed(session, foreignObject(item), "pg_foreign_server", "srvname", item.name)
    : checkNamed(session, foreignObject(item), "pg_foreign_data_wrapper", "fdwname", item.name);

const labelList = (labels: readonly string[]): string =>
  `(${labels.map((label) => `'${label.replaceAll("'", "''")}'`).join(", ")})`;

/** Generated code and literal checks rely on the exact labels, in sort order (ADR 0028). */
const checkEnum = (session: PostgresSession, item: DatabaseEnum) =>
  Effect.map(
    catalogQuery(
      session,
      "external type",
      `SELECT t.typtype::text AS kind, ARRAY(SELECT e.enumlabel::text FROM pg_enum e
        WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) AS labels
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = ${literal(item.identity.schema!)} AND t.typname = ${literal(item.name)}`,
    ),
    ([row]) => {
      const external = enumObject(item);
      if (row === undefined) {
        return [mismatchOf(external, "is missing")];
      }
      if (row["kind"] !== "e") {
        return [mismatchOf(external, "is not an enum")];
      }
      const labels = row["labels"] as readonly string[];
      return JSON.stringify(labels) === JSON.stringify(item.values)
        ? []
        : [
            mismatchOf(
              external,
              `has labels ${labelList(labels)}, declared ${labelList(item.values)}`,
            ),
          ];
    },
  );

const byKey =
  <T>(key: (item: T) => string) =>
  (left: T, right: T): number =>
    key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;

/**
 * The externals in the order of the reports: enums, tables, functions, extensions, wrappers,
 * servers, publications, roles, databases, tablespaces.
 */
const inOrder = (externals: DatabaseExternals = {}) => ({
  databases: (externals.databases ?? []).toSorted(byKey((item) => item.name)),
  enums: (externals.enums ?? []).toSorted(byKey((item) => tableKey(item.identity))),
  extensions: byName(externals.extensions),
  foreignData: (externals.foreignData ?? []).toSorted(
    byKey((item) => `${item.kind === "server" ? 1 : 0}${item.name}`),
  ),
  functions: (externals.functions ?? []).toSorted(byKey(functionKey)),
  publications: (externals.publications ?? []).toSorted(byKey((item) => item.name)),
  roles: (externals.roles ?? []).toSorted(byKey((item) => item.name)),
  tables: (externals.tables ?? []).toSorted(byKey((table) => tableKey(table.identity))),
  tablespaces: (externals.tablespaces ?? []).toSorted(byKey((item) => item.name)),
});

/**
 * Every mismatch between `externals` and the live catalog: enums (ADR 0028 Decision 5), then
 * tables, then functions, then extensions (ADR 0026 Decision 7), then wrappers, servers,
 * publications, roles, databases and tablespaces, each in key or name order. Must
 * run in a transaction set up by `setUpTransaction`.
 */
export const externalMismatches = (
  session: PostgresSession,
  externals: DatabaseExternals | undefined,
): Effect.Effect<readonly ExternalMismatch[], PostgresExecutionError> =>
  Effect.gen(function* () {
    const {
      databases,
      enums,
      extensions,
      foreignData,
      functions,
      publications,
      roles,
      tables,
      tablespaces,
    } = inOrder(externals);
    return [
      ...(yield* Effect.forEach(enums, (item) => checkEnum(session, item))),
      ...(yield* Effect.forEach(tables, (table) => checkTable(session, table))),
      ...(yield* Effect.forEach(functions, (fn) => checkFunction(session, fn))),
      ...(yield* Effect.forEach(extensions, (extension) => checkExtension(session, extension))),
      ...(yield* Effect.forEach(foreignData, (item) => checkForeignData(session, item))),
      ...(yield* Effect.forEach(publications, (item) => checkPublication(session, item))),
      ...(yield* Effect.forEach(roles, (item) => checkCluster(session, "role", item))),
      ...(yield* Effect.forEach(databases, (item) => checkCluster(session, "database", item))),
      ...(yield* Effect.forEach(tablespaces, (item) => checkCluster(session, "tablespace", item))),
    ].flat();
  });

/** Fails with every mismatch of {@link externalMismatches} for the externals of `model`. */
export const checkExternals = (
  session: PostgresSession,
  model: DatabaseSchema,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    const mismatches = yield* externalMismatches(session, model.externals);
    if (mismatches.length) {
      const list = mismatches.map(({ message }) => message).join("; ");
      return yield* Effect.fail(
        new PostgresExecutionError({
          message: `External objects do not match their declarations: ${list}`,
        }),
      );
    }
  });

/** A migration of a run and what the SQL it runs relies on: without `externals`, everything. */
export interface ExternalReliance {
  readonly externals?: DatabaseExternals | undefined;
  readonly id: number;
}

const objectsOf = (externals: DatabaseExternals | undefined): readonly ExternalObject[] => {
  const {
    databases,
    enums,
    extensions,
    foreignData,
    functions,
    publications,
    roles,
    tables,
    tablespaces,
  } = inOrder(externals);
  return [
    ...enums.map(enumObject),
    ...tables.map(tableObject),
    ...functions.map(functionObject),
    ...extensions.map(extensionObject),
    ...foreignData.map(foreignObject),
    ...publications.map(publicationObject),
    ...roles.map((item) => clusterObject("role", item)),
    ...databases.map((item) => clusterObject("database", item)),
    ...tablespaces.map((item) => clusterObject("tablespace", item)),
  ];
};

/** Whether SQL relying on `externals` relies on `part` of the external `key`. */
const reliesOn = (
  externals: DatabaseExternals | undefined,
  key: string,
  part: ExternalPart = { kind: "object" },
): boolean => {
  if (externals === undefined) {
    return true;
  }
  if (part.kind === "object") {
    return objectsOf(externals).some((item) => item.key === key);
  }
  return (externals.tables ?? [])
    .filter((table) => tableObject(table).key === key)
    .some((table) =>
      part.kind === "column"
        ? table.columns.some((column) => column.name === part.column)
        : table.constraints.some(
            (constraint) =>
              constraint.kind === (part.primary ? "PrimaryKey" : "Unique") &&
              sameColumns(constraint.properties["columns"] as readonly string[], part.columns),
          ),
    );
};

const migrationList = (ids: readonly number[]): string =>
  `${ids.length === 1 ? "migration" : "migrations"} ${ids.join(", ")}`;

/**
 * The report of ADR 0038 Decision 2 for the `mismatches` of the externals `checked`. `migrations`
 * are those of the run in order: the pending ones of `apply`, or the one that `down` rolls back.
 */
export const formatExternalsReport = (
  direction: "down" | "up",
  checked: DatabaseExternals | undefined,
  mismatches: readonly ExternalMismatch[],
  migrations: readonly ExternalReliance[],
): string => {
  const down = direction === "down";
  const idsRelyingOn = (key: string, part?: ExternalPart) =>
    migrations.filter(({ externals }) => reliesOn(externals, key, part)).map(({ id }) => id);
  const needs = mismatches.map(({ external, message, part }) => {
    const ids = idsRelyingOn(external.key, part);
    const need = ids.length
      ? `needed by ${down ? "the down script of " : ""}${migrationList(ids)}`
      : "declared in the lock; no migration to apply relies on it";
    return `  ${message}: ${need}`;
  });
  const windows = objectsOf(checked).flatMap(({ key, label }) => {
    const ids = idsRelyingOn(key);
    const [first] = ids;
    const last = ids.at(-1);
    return first === undefined
      ? []
      : [`  ${label}: ${first === last ? first : `${first}–${last}`}`];
  });
  const header = down
    ? `External objects are not compatible with the rollback of ${migrationList(migrations.map(({ id }) => id))}; nothing was rolled back:`
    : "External objects are not compatible with the migrations to apply; nothing was applied:";
  return [
    header,
    ...needs,
    ...(windows.length
      ? ["Migrations relying on each external (change one before the first or after the last):"]
      : []),
    ...windows,
  ].join("\n");
};

/** Fails with the report of {@link formatExternalsReport} when `checked` has a mismatch. */
const checkReliedExternals = (
  session: PostgresSession,
  direction: "down" | "up",
  checked: DatabaseExternals | undefined,
  migrations: readonly ExternalReliance[],
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    const mismatches = yield* externalMismatches(session, checked);
    if (mismatches.length) {
      return yield* Effect.fail(
        new PostgresExecutionError({
          message: formatExternalsReport(direction, checked, mismatches, migrations),
        }),
      );
    }
  });

/** The preflight of `apply`: the externals of `desired`, attributed to the pending migrations. */
export const checkPendingExternals = (
  session: PostgresSession,
  desired: DatabaseSchema,
  pending: readonly MigrationSource[],
): Effect.Effect<void, PostgresExecutionError> =>
  checkReliedExternals(session, "up", desired.externals, pending);

/** What the down SQL of `migration` relies on, when its source says. */
export const downExternals = ({ down }: MigrationSource): DatabaseExternals | undefined =>
  "sql" in down ? down.externals : undefined;

/**
 * ADR 0038 Decisions 2 and 3, rollback: checks what the down SQL of `migration` relies on, and
 * nothing when its source does not say.
 */
export const checkDownExternals = (
  session: PostgresSession,
  migration: MigrationSource,
): Effect.Effect<void, PostgresExecutionError> => {
  const externals = downExternals(migration);
  return externals === undefined
    ? Effect.void
    : checkReliedExternals(session, "down", externals, [{ externals, id: migration.id }]);
};
