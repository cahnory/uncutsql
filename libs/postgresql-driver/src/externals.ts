// The apply-time check of external objects (ADR 0024 Decision 5): the declarations that the
// generated migrations rely on, compared with the live catalog without locking anything.
import { Effect } from "effect";

import { functionKey, tableKey } from "@uncutsql/core";
import type {
  DatabaseExtension,
  DatabaseFunction,
  DatabaseSchema,
  DatabaseTable,
} from "@uncutsql/core";
import type { DataType } from "@uncutsql/postgresql";

import type { PostgresSession } from "./connection.ts";
import { PostgresExecutionError } from "./error.ts";
import { byName, installedExtension } from "./extensions.ts";
import { catalogQuery, literal, parseFormatType } from "./inspect.ts";

/** A model data type as `format_type` writes it, with one `[]` per dimension. */
const formatType = ({ dimensions = 0, modifiers, name }: DataType): string => {
  const [, base = name, zone = ""] = /^(.*?)( with(?:out)? time zone)?$/.exec(name) ?? [];
  const suffix = modifiers === undefined ? "" : `(${modifiers.join(",")})`;
  return `${base}${suffix}${zone}${"[]".repeat(dimensions)}`;
};

const sameColumns = (left: readonly string[], right: readonly string[]): boolean =>
  JSON.stringify(left.toSorted()) === JSON.stringify(right.toSorted());

interface LiveColumn {
  readonly dimensions: number;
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
        'notNull', a.attnotnull))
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
      const parsed = parseFormatType(live.type, live.dimensions);
      const actual = parsed === undefined ? live.type : formatType(parsed);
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
    const types = (fn.signature as unknown as readonly DataType[]).map(formatType);
    const label = `function ${schema}.${fn.name}(${types.join(", ")})`;
    const [row] = yield* catalogQuery(
      session,
      "external function",
      `SELECT p.prokind::text AS kind, p.provolatile::text AS volatility,
        p.proretset AS "returnsSet", pg_get_function_result(p.oid) AS result
      FROM pg_proc p
      WHERE p.oid = to_regprocedure(format('%I.%I(%s)', ${literal(schema)}, ${literal(fn.name)},
        ${literal(types.join(", "))}))::oid`,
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
    if (row["result"] !== expected || row["returnsSet"] !== setOf) {
      mismatches.push(`${label} returns ${String(row["result"])}, declared ${expected}`);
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

const byKey =
  <T>(key: (item: T) => string) =>
  (left: T, right: T): number =>
    key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;

/**
 * Fails with every mismatch between the externals of `model` and the live catalog: tables, then
 * functions, then extensions (ADR 0026 Decision 7), each in key or name order. Must run in a transaction set up by `setUpTransaction`.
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
    const mismatches = [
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
