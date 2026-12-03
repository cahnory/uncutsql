// The apply-time check of external objects (ADR 0024 Decision 5): the declarations that the
// generated migrations rely on, compared with the live catalog without locking anything.
import { Effect } from "effect";

import { functionKey, tableKey } from "@uncutsql/core";
import type {
  DatabaseEnum,
  DatabaseExtension,
  DatabaseFunction,
  DatabaseSchema,
  DatabaseTable,
} from "@uncutsql/core";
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
  JSON.stringify(left.toSorted()) === JSON.stringify(right.toSorted());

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

const checkTable = (session: PostgresSession, table: DatabaseTable) =>
  Effect.gen(function* () {
    const schema = table.identity.schema!;
    const label = `table ${schema}.${table.name}`;
    const [row] = yield* catalogQuery(session, "external table", tableQuery(schema, table.name));
    if (row === undefined) {
      return [`${label} is missing`];
    }
    if (row["kind"] !== "r" && row["kind"] !== "p") {
      return [`${label} is not an ordinary or partitioned table`];
    }
    const columns = (row["columns"] ?? []) as readonly LiveColumn[];
    const keys = (row["keys"] ?? []) as readonly LiveKey[];
    const mismatches: string[] = [];
    for (const column of table.columns) {
      const live = columns.find((item) => item.name === column.name);
      const subject = `${label} column ${column.name}`;
      if (live === undefined) {
        mismatches.push(`${subject} is missing`);
        continue;
      }
      const actual = liveText(live.type, live.dimensions, live.extensionType, live.enumType);
      const expected = formatType(column.dataType as unknown as DataType);
      if (actual !== expected) {
        mismatches.push(`${subject} is ${actual}, declared ${expected}`);
      }
      if (!live.notNull && column.constraints.some((item) => item.kind === "NotNull")) {
        mismatches.push(`${subject} is nullable, declared NOT NULL`);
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
          `${label} has no ${primary ? "primary" : "unique"} key on (${declared.join(", ")})`,
        );
      }
    }
    return mismatches;
  });

const checkFunction = (session: PostgresSession, fn: DatabaseFunction) =>
  Effect.gen(function* () {
    const schema = fn.identity.schema!;
    const signature = fn.signature as unknown as readonly DataType[];
    const label = `function ${schema}.${fn.name}(${signature.map(formatType).join(", ")})`;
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
      return [`${label} is missing`];
    }
    if (row["kind"] !== "f") {
      return [`${label} is not an ordinary function`];
    }
    const mismatches: string[] = [];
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
      mismatches.push(`${label} returns ${result}, declared ${expected}`);
    }
    // Without a declared volatility, the live one is not compared.
    const volatility = fn.definition["volatility"];
    const names: Readonly<Record<string, string>> = { i: "immutable", s: "stable", v: "volatile" };
    const actual = names[String(row["volatility"])];
    if (volatility !== undefined && actual !== volatility) {
      mismatches.push(`${label} is ${actual}, declared ${String(volatility)}`);
    }
    return mismatches;
  });

const checkExtension = (session: PostgresSession, { name, schema, version }: DatabaseExtension) =>
  Effect.map(installedExtension(session, name), (installed) => {
    const label = `extension ${name}`;
    if (installed === undefined) {
      return [`${label} is missing`];
    }
    const mismatches: string[] = [];
    if (installed.schema !== schema) {
      mismatches.push(`${label} is in schema ${installed.schema}, declared ${schema}`);
    }
    // Without a pinned version, the live one is not compared.
    if (version !== undefined && installed.version !== version) {
      mismatches.push(`${label} is version ${installed.version}, declared ${version}`);
    }
    return mismatches;
  });

const labelList = (labels: readonly string[]): string =>
  `(${labels.map((label) => `'${label.replaceAll("'", "''")}'`).join(", ")})`;

/** Generated code and literal checks rely on the exact labels, in sort order (ADR 0028). */
const checkEnum = (session: PostgresSession, { identity, name, values }: DatabaseEnum) =>
  Effect.map(
    catalogQuery(
      session,
      "external type",
      `SELECT t.typtype::text AS kind, ARRAY(SELECT e.enumlabel::text FROM pg_enum e
        WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) AS labels
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = ${literal(identity.schema!)} AND t.typname = ${literal(name)}`,
    ),
    ([row]) => {
      const label = `type ${identity.schema}.${name}`;
      if (row === undefined) {
        return [`${label} is missing`];
      }
      if (row["kind"] !== "e") {
        return [`${label} is not an enum`];
      }
      const labels = row["labels"] as readonly string[];
      return JSON.stringify(labels) === JSON.stringify(values)
        ? []
        : [`${label} has labels ${labelList(labels)}, declared ${labelList(values)}`];
    },
  );

const byKey =
  <T>(key: (item: T) => string) =>
  (left: T, right: T): number =>
    key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;

/**
 * Fails with every mismatch between the externals of `model` and the live catalog: enums (ADR 0028
 * Decision 5), then tables, then functions, then extensions (ADR 0026 Decision 7), each in key or
 * name order. Must run in a transaction set up by `setUpTransaction`.
 */
export const checkExternals = (
  session: PostgresSession,
  model: DatabaseSchema,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    const tables = (model.externals?.tables ?? []).toSorted(
      byKey((table) => tableKey(table.identity)),
    );
    const functions = (model.externals?.functions ?? []).toSorted(byKey(functionKey));
    const enums = (model.externals?.enums ?? []).toSorted(byKey((item) => tableKey(item.identity)));
    const mismatches = [
      ...(yield* Effect.forEach(enums, (item) => checkEnum(session, item))),
      ...(yield* Effect.forEach(tables, (table) => checkTable(session, table))),
      ...(yield* Effect.forEach(functions, (fn) => checkFunction(session, fn))),
      ...(yield* Effect.forEach(byName(model.externals?.extensions), (extension) =>
        checkExtension(session, extension),
      )),
    ].flat();
    if (mismatches.length) {
      return yield* Effect.fail(
        new PostgresExecutionError({
          message: `External objects do not match their declarations: ${mismatches.join("; ")}`,
        }),
      );
    }
  });
