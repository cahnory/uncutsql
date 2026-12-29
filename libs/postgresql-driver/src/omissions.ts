// The omissions of `extract` (ADR 0031 Decisions 2 and 3): the refusals of `inspectForExtract`
// and the dependents of the units they drop.
import { Effect } from "effect";

import { dependentUnits, sortExtractOmissions } from "@uncutsql/core";
import type { DatabaseSchema, ExtractOmission, UnitDependency } from "@uncutsql/core";

import type { PostgresSession } from "./connection.ts";
import type { PostgresExecutionError } from "./error.ts";
import { catalogQuery, constraintIndexTable, unitAddress } from "./inspect.ts";
import type { ExtractInspection, Refusal } from "./inspect.ts";

export const omissionOfRefusal = ({ category, kind, name, suffix }: Refusal): ExtractOmission => ({
  category,
  kind,
  name,
  ...(suffix === undefined ? {} : { detail: suffix }),
});

/** `model` without the objects of `omitted`. */
const without = (model: DatabaseSchema, omitted: ReadonlySet<object>): DatabaseSchema => {
  const kept = <A extends object>(items: readonly A[]) =>
    items.filter((item) => !omitted.has(item));
  const {
    accessMethods,
    casts,
    collations,
    conversions,
    domains,
    enums,
    extensions,
    foreignData,
    functions,
    languages,
    namespaces,
    operatorFamilies,
    operators,
    publications,
    sequences,
    statistics,
    subscriptions,
    tables,
    textSearch,
    transforms,
    triggers,
    types,
    views,
  } = model;
  const optional = <K extends string, A extends object>(
    key: K,
    items: readonly A[] | undefined,
  ) => {
    const remaining = kept(items ?? []);
    return (remaining.length ? { [key]: remaining } : {}) as { readonly [P in K]?: A[] };
  };
  return {
    ...optional("extensions", extensions),
    ...optional("enums", enums),
    ...optional("collations", collations),
    ...optional("domains", domains),
    ...optional("types", types),
    ...optional("functions", functions),
    ...(namespaces === undefined ? {} : { namespaces }),
    ...optional("sequences", sequences),
    tables: kept(tables).map((table) => {
      if (!table.indexes?.some((index) => omitted.has(index))) {
        return table;
      }
      const { indexes, ...rest } = table;
      const remaining = kept(indexes);
      return remaining.length ? { ...rest, indexes: remaining } : rest;
    }),
    ...optional("views", views),
    ...optional("triggers", triggers),
    ...optional("statistics", statistics),
    ...optional("accessMethods", accessMethods),
    ...optional("conversions", conversions),
    ...optional("operators", operators),
    ...optional("textSearch", textSearch),
    ...optional("foreignData", foreignData),
    ...optional("publications", publications),
    ...optional("subscriptions", subscriptions),
    ...optional(
      "operatorFamilies",
      kept(operatorFamilies ?? []).map((family) => {
        const { classes, ...rest } = family;
        const remaining = kept(classes ?? []);
        return remaining.length ? { ...rest, classes: remaining } : rest;
      }),
    ),
    ...optional("casts", casts),
    ...optional("transforms", transforms),
    ...optional("languages", languages),
  };
};

/**
 * The unit of every catalog row that can be one end of a dependency between units: constraints,
 * defaults, row types, array types, `_RETURN` rules and the indexes of constraints belong to
 * their relation or type, and identity sequences to their table. Other rules and policies have no
 * unit.
 */
export const unitAddresses = (): string => {
  const own = (catalog: string, where = "true") =>
    `SELECT '${catalog}'::regclass AS classid, o.oid AS objid,
      ${unitAddress(catalog, "o.oid")} AS unit FROM ${catalog} o WHERE ${where}`;
  const addresses = [
    `SELECT 'pg_class'::regclass AS classid, c.oid AS objid, ${unitAddress(
      "pg_class",
      `COALESCE(${constraintIndexTable("c")},
        (SELECT d.refobjid FROM pg_depend d
          JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
          WHERE c.relkind = 'S' AND d.classid = 'pg_class'::regclass AND d.objid = c.oid
            AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'i' AND a.attidentity <> ''
          LIMIT 1),
        c.oid)`,
    )} AS unit FROM pg_class c`,
    `SELECT 'pg_type'::regclass, t.oid, CASE WHEN base.typrelid <> 0
        THEN ${unitAddress("pg_class", "base.typrelid")}
        ELSE ${unitAddress("pg_type", "base.oid")} END
      FROM pg_type t
      LEFT JOIN pg_type element ON element.oid = t.typelem AND element.typarray = t.oid
      JOIN pg_type base ON base.oid = COALESCE(element.oid, t.oid)`,
    `SELECT 'pg_constraint'::regclass, k.oid, CASE WHEN k.conrelid <> 0
        THEN ${unitAddress("pg_class", "k.conrelid")}
        ELSE ${unitAddress("pg_type", "k.contypid")} END FROM pg_constraint k`,
    `SELECT 'pg_attrdef'::regclass, d.oid, ${unitAddress("pg_class", "d.adrelid")}
      FROM pg_attrdef d`,
    `SELECT 'pg_rewrite'::regclass, r.oid, ${unitAddress("pg_class", "r.ev_class")}
      FROM pg_rewrite r WHERE r.rulename = '_RETURN'`,
    own("pg_trigger"),
    own("pg_proc"),
    own("pg_collation"),
    own("pg_statistic_ext"),
    own("pg_language"),
    own("pg_am"),
    own("pg_conversion"),
    own("pg_operator"),
    own("pg_opfamily"),
    own("pg_opclass"),
    own("pg_cast"),
    own("pg_transform"),
    own("pg_ts_parser"),
    own("pg_ts_template"),
    own("pg_ts_dict"),
    own("pg_ts_config"),
    own("pg_publication"),
    // Subscriptions are shared objects: only those of this database are units.
    own(
      "pg_subscription",
      "o.subdbid = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())",
    ),
    own("pg_foreign_data_wrapper"),
    own("pg_foreign_server"),
    // `pg_user_mapping` itself is readable by superusers only; its view lists every mapping.
    `SELECT 'pg_user_mapping'::regclass, m.umid, ${unitAddress("pg_user_mapping", "m.umid")}
      FROM pg_user_mappings m`,
  ];
  return addresses.join("\n    UNION ALL ");
};

// A child table or partition depends on its parent (`pg_inherits`, not `pg_depend`), and an
// attached index on its parent index (ADR 0056 Decision 5.11).
const dependencyQuery = (): string => `
    WITH address AS (${unitAddresses()})
    SELECT DISTINCT dependent, referenced FROM (
      SELECT a.unit AS dependent, b.unit AS referenced
      FROM pg_depend d
      JOIN address a ON a.classid = d.classid AND a.objid = d.objid
      JOIN address b ON b.classid = d.refclassid AND b.objid = d.refobjid
      WHERE d.deptype IN ('n', 'a') AND a.unit <> b.unit
      UNION ALL
      SELECT a.unit, b.unit
      FROM pg_inherits h
      JOIN address a ON a.classid = 'pg_class'::regclass AND a.objid = h.inhrelid
      JOIN address b ON b.classid = 'pg_class'::regclass AND b.objid = h.inhparent
      WHERE a.unit <> b.unit
    ) found
    ORDER BY 1, 2`;

/** The dependencies between units: `pg_depend` rows of type `n` or `a`, and inheritance. */
export const readDependencies = (
  session: PostgresSession,
): Effect.Effect<readonly UnitDependency[], PostgresExecutionError> =>
  Effect.map(catalogQuery(session, "dependencies", dependencyQuery()), (rows) =>
    rows.map((row) => ({
      dependent: String(row["dependent"]),
      referenced: String(row["referenced"]),
    })),
  );

export interface ExtractModel {
  /** The model without the refused units and their dependents. */
  readonly model: DatabaseSchema;
  readonly omitted: readonly ExtractOmission[];
  /** The addresses of the omitted units: the refused ones and their dependents. */
  readonly units: ReadonlySet<string>;
}

/**
 * The model of `inspection` without the units at the addresses `units`, nor their access lists.
 * Default privileges belong to no unit.
 */
export const omitUnits = (
  inspection: ExtractInspection,
  units: ReadonlySet<string>,
): DatabaseSchema => {
  const model = without(
    inspection.model,
    new Set([...units].flatMap((unit) => inspection.units.get(unit)?.object ?? [])),
  );
  const privileges = (inspection.model.privileges ?? []).filter(
    (list) => !units.has(inspection.lists.get(list) ?? ""),
  );
  const { defaultPrivileges } = inspection.model;
  return {
    ...model,
    ...(privileges.length ? { privileges } : {}),
    ...(defaultPrivileges === undefined ? {} : { defaultPrivileges }),
  };
};

/**
 * Omits the dependents of the units that `inspection` refused, read from `pg_depend`, and returns
 * every omission in order. Must run in the transaction of the inspection.
 */
export const omitDependents = (
  session: PostgresSession,
  inspection: ExtractInspection,
): Effect.Effect<ExtractModel, PostgresExecutionError> =>
  Effect.map(readDependencies(session), (dependencies) => {
    const dependents = dependentUnits(inspection.refusals, inspection.units, dependencies);
    return {
      model: omitUnits(inspection, new Set(dependents.keys())),
      omitted: sortExtractOmissions([
        ...inspection.refusals.map(omissionOfRefusal),
        ...dependents.values(),
      ]),
      units: new Set([
        ...inspection.refusals.flatMap(({ unit }) => (unit === undefined ? [] : [unit])),
        ...dependents.keys(),
      ]),
    };
  });
