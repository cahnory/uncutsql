// The `extract` operation (ADR 0031 Decisions 1 and 6): the managed scope, the definitions read
// under `search_path = pg_catalog`, the assembly of the collecting introspection, the dialect's
// definitions and parts and the external declarations, and the self-check.
import { isDeepStrictEqual } from "node:util";

import { Effect } from "effect";

import {
  defaultPrivilegesKey,
  foreignDataKey,
  foreignDataLabel,
  functionKey,
  operatorClassKey,
  operatorClassLabel,
  operatorFamilyKey,
  operatorFamilyLabel,
  operatorKey,
  operatorLabel,
  privilegesKey,
  sortExtractOmissions,
  tableKey,
  textSearchKey,
  triggerKey,
} from "@uncutsql/core";
import type {
  DatabaseCast,
  DatabaseExternals,
  DatabaseFunction,
  DatabasePrivileges,
  DatabaseSchema,
  DatabaseTransform,
  DatabaseTrigger,
  ExtractOptions,
  ExtractResult,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
import {
  canonicalDatabaseSchema,
  dialect,
  restoreDefinitions,
  schemaParts,
} from "@uncutsql/postgresql";
import type { ExtractDefinitions, SchemaPart } from "@uncutsql/postgresql";

import type { PostgresSession } from "./connection.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import {
  catalogQuery,
  inspectForExtract,
  listUserNamespaces,
  managedNamespace,
  notExtensionOwned,
  unitAddress,
  userNamespace,
} from "./inspect.ts";
import type { ExtractInspection, Refusal } from "./inspect.ts";
import { omitDependents, omitUnits } from "./omissions.ts";
import { externalRoles, externalTablespaces, inspectExternalReferences } from "./references.ts";
import { everyObject } from "./scope.ts";

const defaultScope = ["public"];

const fail = (message: string) => Effect.fail(new PostgresExecutionError({ message }));

/** Fails for the first managed schema the database lacks; returns the notes on the others. */
const checkScope = (session: PostgresSession, scope: readonly string[]) =>
  Effect.gen(function* () {
    const present = new Set(yield* listUserNamespaces(session));
    const missing = scope.find((name) => !present.has(name));
    if (missing !== undefined) {
      return yield* fail(
        `Schema ${missing} is in managedSchemas but the database has no such schema; create it or remove it from managedSchemas`,
      );
    }
    const others = (yield* catalogQuery(
      session,
      "unmanaged schemas",
      `SELECT n.nspname AS name FROM pg_namespace n
      WHERE ${userNamespace("n")} AND ${notExtensionOwned("pg_namespace", "n.oid")}
      ORDER BY n.nspname COLLATE "C"`,
    ))
      .map((row) => String(row["name"]))
      .filter((name) => !scope.includes(name));
    return others.length ? [`Not extracted (not in managedSchemas): ${others.join(", ")}`] : [];
  });

const definitionQueries = (scope: readonly string[]) => {
  const relation = (oid: string) => `JOIN pg_class c ON c.oid = ${oid}
    JOIN pg_namespace n ON n.oid = c.relnamespace`;
  const managed = managedNamespace("n", scope);
  return {
    checks: `SELECT ${unitAddress("pg_class", "c.oid")} AS unit, n.nspname AS schema,
        c.relname AS "table", k.conname AS name, pg_get_constraintdef(k.oid) AS text
      FROM pg_constraint k ${relation("k.conrelid")}
      WHERE k.contype = 'c' AND ${managed}`,
    collations: `SELECT n.nspname AS schema, co.collname AS name,
        CASE co.collprovider WHEN 'c' THEN 'libc' WHEN 'i' THEN 'icu' WHEN 'b' THEN 'builtin' END
          AS provider,
        co.colllocale AS locale, co.collcollate AS collate, co.collctype AS ctype,
        co.collisdeterministic AS deterministic, co.collicurules AS rules
      FROM pg_collation co JOIN pg_namespace n ON n.oid = co.collnamespace
      WHERE ${managed} AND ${notExtensionOwned("pg_collation", "co.oid")}`,
    columns: `SELECT ${unitAddress("pg_class", "c.oid")} AS unit, n.nspname AS schema,
        c.relname AS "table", a.attname AS column, pg_get_expr(d.adbin, d.adrelid) AS text
      FROM pg_attrdef d
      JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum ${relation("d.adrelid")}
      WHERE ${managed}`,
    domainChecks: `SELECT ${unitAddress("pg_type", "t.oid")} AS unit, n.nspname AS schema,
        t.typname AS name, k.conname AS constraint, pg_get_constraintdef(k.oid) AS text
      FROM pg_constraint k
      JOIN pg_type t ON t.oid = k.contypid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE k.contype = 'c' AND ${managed}`,
    domainDefaults: `SELECT ${unitAddress("pg_type", "t.oid")} AS unit, n.nspname AS schema,
        t.typname AS name, pg_get_expr(t.typdefaultbin, 0) AS text
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype = 'd' AND ${managed}`,
    functionBodies: `SELECT ${unitAddress("pg_proc", "p.oid")} AS unit,
        pg_get_function_sqlbody(p.oid) AS text
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prosqlbody IS NOT NULL AND ${managed}`,
    functions: `SELECT ${unitAddress("pg_proc", "p.oid")} AS unit,
        pg_get_expr(p.proargdefaults, 0) AS text
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.proargdefaults IS NOT NULL AND ${managed}`,
    indexes: `SELECT ${unitAddress("pg_class", "c.oid")} AS unit, n.nspname AS schema,
        c.relname AS name, pg_get_indexdef(c.oid) AS text
      FROM pg_index x ${relation("x.indexrelid")}
      WHERE ${managed}`,
    partitionKeys: `SELECT ${unitAddress("pg_class", "c.oid")} AS unit, n.nspname AS schema,
        c.relname AS name, pg_get_partkeydef(c.oid) AS text
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'p' AND ${managed}`,
    publications: `SELECT ${unitAddress("pg_publication", "p.oid")} AS unit, n.nspname AS schema,
        c.relname AS "table", p.pubname AS name, pg_get_expr(r.prqual, r.prrelid) AS text
      FROM pg_publication_rel r
      JOIN pg_publication p ON p.oid = r.prpubid
      ${relation("r.prrelid")}
      WHERE r.prqual IS NOT NULL AND ${managed}`,
    statistics: `SELECT ${unitAddress("pg_statistic_ext", "s.oid")} AS unit, n.nspname AS schema,
        s.stxname AS name, pg_get_statisticsobjdef(s.oid) AS text
      FROM pg_statistic_ext s JOIN pg_namespace n ON n.oid = s.stxnamespace
      WHERE ${managed} AND ${notExtensionOwned("pg_statistic_ext", "s.oid")}`,
    triggers: `SELECT ${unitAddress("pg_trigger", "t.oid")} AS unit, n.nspname AS schema,
        c.relname AS "table", t.tgname AS name, pg_get_triggerdef(t.oid) AS text
      FROM pg_trigger t ${relation("t.tgrelid")}
      WHERE NOT t.tgisinternal AND ${managed}`,
    views: `SELECT ${unitAddress("pg_class", "c.oid")} AS unit, n.nspname AS schema,
        c.relname AS name, pg_get_viewdef(c.oid) AS text
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v', 'm') AND ${managed}`,
  };
};

/**
 * The deparsed definitions of the managed namespaces. Must run under `search_path = pg_catalog`.
 * The `pg_get_*def` functions read the latest catalog, not the transaction snapshot (H3), so an
 * object dropped meanwhile can have no text; it is then refused or fails the self-check.
 */
const readDefinitions = (
  session: PostgresSession,
  scope: readonly string[],
  units: ExtractInspection["units"],
) =>
  Effect.gen(function* () {
    const queries = definitionQueries(scope);
    const read = <A>(name: keyof typeof queries) =>
      Effect.map(
        catalogQuery(session, `${name} definitions`, queries[name]),
        (rows) => rows.filter((row) => row["text"] !== null) as unknown as A[],
      );
    type Items<K extends keyof ExtractDefinitions> = NonNullable<ExtractDefinitions[K]>[number];
    const keyed = (rows: readonly { text: string; unit: string }[]) =>
      rows.flatMap(({ text, unit }) => {
        const model = units.get(unit)?.object as DatabaseFunction | undefined;
        return model === undefined ? [] : [{ key: functionKey(model), text, unit }];
      });
    const functions = keyed(yield* read<{ text: string; unit: string }>("functions"));
    const functionBodies = keyed(yield* read<{ text: string; unit: string }>("functionBodies"));
    return {
      checks: yield* read<Items<"checks">>("checks"),
      collations: yield* read<Items<"collations">>("collations"),
      columns: yield* read<Items<"columns">>("columns"),
      domainChecks: yield* read<Items<"domainChecks">>("domainChecks"),
      domainDefaults: yield* read<Items<"domainDefaults">>("domainDefaults"),
      functionBodies,
      functions,
      indexes: yield* read<Items<"indexes">>("indexes"),
      partitionKeys: yield* read<Items<"partitionKeys">>("partitionKeys"),
      publications: yield* read<Items<"publications">>("publications"),
      statistics: yield* read<Items<"statistics">>("statistics"),
      triggers: yield* read<Items<"triggers">>("triggers"),
      views: yield* read<Items<"views">>("views"),
    } satisfies ExtractDefinitions;
  });

interface Entry {
  /** The words that name the object in messages. */
  readonly label: string;
  readonly object: unknown;
}

/** The objects of a model, by kind and identity. */
const entriesOf = (
  model: DatabaseSchema,
  externals: DatabaseExternals,
): ReadonlyMap<string, Entry> => {
  const entries = new Map<string, Entry>();
  const add = <A>(
    kind: string,
    items: readonly A[] | undefined,
    key: (item: A) => string,
    name: (item: A) => string,
  ) => {
    for (const object of items ?? []) {
      entries.set(`${kind} ${key(object)}`, { label: `${kind} ${name(object)}`, object });
    }
  };
  const named = ({ name }: { readonly name: string }) => name;
  const qualified = ({ identity }: { readonly identity: { name: string; schema?: string } }) =>
    `${identity.schema}.${identity.name}`;
  const identified = (item: { readonly identity: { name: string; schema?: string } }) =>
    tableKey(item.identity);
  const transformKey = ({ language, type }: DatabaseTransform) =>
    `for ${JSON.stringify(type)} language ${language}`;
  const triggered = ({ name, target }: DatabaseTrigger) =>
    `${target.schema}.${target.name}.${name}`;
  add("schema", model.namespaces, named, named);
  add("extension", model.extensions, named, named);
  add("type", model.enums, identified, qualified);
  add("collation", model.collations, identified, qualified);
  add("domain", model.domains, identified, qualified);
  add("type", model.types, identified, qualified);
  add("sequence", model.sequences, identified, qualified);
  add("function", model.functions, functionKey, qualified);
  add("table", model.tables, identified, qualified);
  add("view", model.views, identified, qualified);
  add("trigger", model.triggers, triggerKey, triggered);
  add("statistics", model.statistics, identified, qualified);
  add("language", model.languages, named, named);
  add("access method", model.accessMethods, named, named);
  add("conversion", model.conversions, identified, qualified);
  add("operator", model.operators, operatorKey, operatorLabel);
  add("foreign data", model.foreignData, foreignDataKey, foreignDataLabel);
  add("publication", model.publications, named, named);
  add("subscription", model.subscriptions, named, named);
  add(
    "text search",
    model.textSearch,
    textSearchKey,
    ({ identity, kind }) => `${kind} ${identity.schema}.${identity.name}`,
  );
  // A family is compared without its classes, which are entries of their own.
  add(
    "operator family",
    model.operatorFamilies?.map(({ classes: _classes, ...family }) => family),
    operatorFamilyKey,
    operatorFamilyLabel,
  );
  for (const family of model.operatorFamilies ?? []) {
    add(
      "operator class",
      family.classes,
      (item) => operatorClassKey(family.method, item),
      (item) => operatorClassLabel({ identity: item.identity, method: family.method }),
    );
  }
  const castLabel = ({ source, target }: DatabaseCast) =>
    `from ${JSON.stringify(source)} to ${JSON.stringify(target)}`;
  add("cast", model.casts, castLabel, castLabel);
  add("transform", model.transforms, transformKey, transformKey);
  const listed = ({ target }: DatabasePrivileges) => privilegesKey(target);
  add("privileges on", model.privileges, listed, listed);
  add(
    "default privileges",
    model.defaultPrivileges,
    defaultPrivilegesKey,
    ({ objects, role, schema }) =>
      `for role ${role}${schema === undefined ? "" : ` in schema ${schema}`} on ${objects}`,
  );
  add("external extension", externals.extensions, named, named);
  add("external type", externals.enums, identified, qualified);
  add("external function", externals.functions, functionKey, qualified);
  add("external table", externals.tables, identified, qualified);
  add("external role", externals.roles, named, named);
  add("external tablespace", externals.tablespaces, named, named);
  return entries;
};

/**
 * `model` without the names of the `NOT NULL` constraints taken from a parent and without the
 * marks of the keys and foreign keys a partition gets from its parent: the inspected model carries
 * them, which the canonical model leaves out.
 */
const unnamedInherited = (model: DatabaseSchema): DatabaseSchema => ({
  ...model,
  tables: model.tables.map((table) => ({
    ...table,
    columns: table.columns.map((column) => ({
      ...column,
      constraints: column.constraints.map((item) => {
        if (item.kind !== "NotNull" || item.properties["inherited"] === undefined) {
          return item;
        }
        const { name: _name, ...properties } = item.properties;
        return { ...item, properties };
      }),
    })),
    constraints: table.constraints.map((item) => {
      if (item.kind === "Check" || item.properties["inherited"] === undefined) {
        return item;
      }
      const { inherited: _inherited, local: _local, ...properties } = item.properties;
      return { ...item, properties };
    }),
  })),
});

/**
 * Checks that `parts` read back as `expected`, the inspected model without the omitted units,
 * whose definitions are presence only, and as `externals`. `parts` are joined in their order, the
 * load order that every directory reader computes (ADR 0062 Decision 5.4).
 */
export const checkReadBack = (
  parts: readonly SchemaPart[],
  expected: DatabaseSchema,
  externals: DatabaseExternals,
): Effect.Effect<void, PostgresExecutionError> => {
  const differs = (entries: string) =>
    `Extracted schema does not read back as the database: ${entries}`;
  return dialect.parse(parts.map((part) => part.sql).join("\n")).pipe(
    Effect.flatMap((statements) => dialect.toDatabaseSchema(statements)),
    Effect.flatMap((model) =>
      Effect.map(canonicalDatabaseSchema(model), (canonical) =>
        entriesOf(canonical, model.externals ?? {}),
      ),
    ),
    Effect.mapError((error) => new PostgresExecutionError({ message: differs(error.message) })),
    Effect.flatMap((actual) => {
      const wanted = entriesOf(unnamedInherited(expected), externals);
      const entries = [...new Set([...wanted.keys(), ...actual.keys()])]
        .filter((key) => !isDeepStrictEqual(actual.get(key)?.object, wanted.get(key)?.object))
        .map((key) => (wanted.get(key) ?? actual.get(key))!.label)
        .toSorted(compareCodePoints);
      return entries.length ? fail(differs(entries.join(", "))) : Effect.void;
    }),
  );
};

/**
 * The schema of the database `session` is connected to. Must run in one repeatable-read
 * transaction under the session settings of migration transactions; it leaves `search_path`
 * changed.
 */
export const extractSchema = (
  session: PostgresSession,
  options: ExtractOptions = {},
): Effect.Effect<ExtractResult, PostgresExecutionError> =>
  Effect.gen(function* () {
    const scope = options.managedSchemas ?? defaultScope;
    const notes = yield* checkScope(session, scope);
    const inspection = yield* inspectForExtract(session, {
      namespaces: scope,
      objects: everyObject,
    });
    yield* catalogQuery(session, "search path", "SET LOCAL search_path = pg_catalog");
    const definitions = yield* readDefinitions(session, scope, inspection.units);
    yield* catalogQuery(session, "search path", "SET LOCAL search_path = public");
    const refusals = (yield* restoreDefinitions(inspection.model, definitions)).refusals.map(
      ({ category, detail, kind, name, unit }): Refusal => ({
        category,
        kind,
        name,
        suffix: detail,
        ...(unit === undefined ? {} : { unit }),
      }),
    );
    const complete = { ...inspection, refusals: [...inspection.refusals, ...refusals] };
    const managed = yield* omitDependents(session, complete);
    const external = yield* inspectExternalReferences(session, scope, managed.units);
    const expected = omitUnits(inspection, new Set([...managed.units, ...external.units]));
    const roles = externalRoles(expected);
    const tablespaces = externalTablespaces(expected);
    const declared = {
      ...external.externals,
      ...(roles.length ? { roles } : {}),
      ...(tablespaces.length ? { tablespaces } : {}),
    };
    const externals = Object.keys(declared).length ? declared : undefined;
    // The texts of omitted objects are ignored, so nothing is refused here.
    const { model } = yield* restoreDefinitions(
      { ...expected, ...(externals === undefined ? {} : { externals }) },
      definitions,
    );
    const parts = yield* schemaParts(model).pipe(
      Effect.mapError(
        (error) =>
          new PostgresExecutionError({
            message: `Cannot write the extracted schema: ${describeCause(error)}`,
          }),
      ),
    );
    yield* checkReadBack(parts, expected, declared);
    return {
      notes,
      omitted: sortExtractOmissions([...managed.omitted, ...external.omitted]),
      parts,
    };
  });
