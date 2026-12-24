// The external declarations of `extract` (ADR 0031 Decision 8): the objects outside the managed
// scope that the kept managed units reference, read from the catalog.
import { Effect } from "effect";

import { functionKey, sortExtractOmissions, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseEnum,
  DatabaseExtension,
  DatabaseExternals,
  DatabaseFunction,
  DatabaseIndex,
  DatabaseSchema,
  DatabaseTable,
  ExtractOmission,
  SchemaValue,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";
import { builtinRoles, extensionByName, fixedExtensionSchema } from "@uncutsql/postgresql";

import type { PostgresSession } from "./connection.ts";
import type { PostgresExecutionError } from "./error.ts";
import {
  catalogQuery,
  constraintIndexTable,
  enumTypeOf,
  extensionTypeOf,
  functionKinds,
  identityOwned,
  liveType,
  managedNamespace,
  notExtensionOwned,
  notExtensionRelation,
  notHistory,
  unitAddress,
} from "./inspect.ts";
import type { Refusal } from "./inspect.ts";
import { dependentUnits, omissionOfRefusal, readDependencies, unitAddresses } from "./omissions.ts";
import type { UnitDependency } from "./omissions.ts";

export interface ExternalReferences {
  /** The declarations that the remaining units need, each list ordered by key. */
  readonly externals: DatabaseExternals;
  /** The external objects that cannot be declared, and the units that depend on them. */
  readonly omitted: readonly ExtractOmission[];
  /** The addresses of the managed units that this call omits, each a `dependent` of `omitted`. */
  readonly units: ReadonlySet<string>;
}

/** The relations below this OID are pinned: PostgreSQL records no dependency on them. */
const firstUnpinnedOid = 12_000;

/** The offset of the column numbers in the bitmaps of a node tree, which include system columns. */
const columnBitOffset = 7;

const permissions = /\{RTEPERMISSIONINFO :relid (\d+) [^{}]*?:selectedCols \(b([^)]*)\)/g;

/** The columns of pinned relations that the node tree of a view query reads. */
const pinnedReads = (tree: string) =>
  [...tree.matchAll(permissions)]
    .filter((match) => Number(match[1]) < firstUnpinnedOid)
    .map((match) => ({
      columns: match[2]!
        .split(" ")
        .filter((bit) => bit !== "")
        .map((bit) => Number(bit) - columnBitOffset)
        .filter((column) => column > 0),
      relation: match[1]!,
    }));

const unitsQuery = (scope: readonly string[]): string => {
  const managed = managedNamespace("n", scope);
  const qualified = (name: string) => `n.nspname || '.' || ${name}`;
  return `
    SELECT ${unitAddress("pg_class", "c.oid")} AS unit,
      CASE WHEN c.relkind IN ('r', 'p', 'f') THEN 'table' WHEN c.relkind = 'v' THEN 'view'
        WHEN c.relkind = 'm' THEN 'materialized view' WHEN c.relkind = 'S' THEN 'sequence'
        ELSE 'index' END AS kind,
      ${qualified("c.relname")} AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_index x ON x.indexrelid = c.oid
    LEFT JOIN pg_class t ON t.oid = x.indrelid
    WHERE c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S', 'i', 'I') AND ${managed} AND ${notExtensionRelation("c")}
      AND ${notHistory("n", "c")} AND (t.oid IS NULL OR ${notHistory("n", "t")})
      AND ${constraintIndexTable("c")} IS NULL AND NOT (c.relkind = 'S' AND ${identityOwned("c")})
    UNION ALL
    SELECT ${unitAddress("pg_proc", "p.oid")}, 'function', ${qualified("p.proname")}
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${managed} AND ${notExtensionOwned("pg_proc", "p.oid")}
    UNION ALL
    SELECT ${unitAddress("pg_type", "e.oid")}, 'enum', ${qualified("e.typname")}
    FROM pg_type e JOIN pg_namespace n ON n.oid = e.typnamespace
    WHERE e.typtype = 'e' AND ${managed} AND ${notExtensionOwned("pg_type", "e.oid")}
    UNION ALL
    SELECT ${unitAddress("pg_trigger", "g.oid")}, 'trigger',
      ${qualified("c.relname || '.' || g.tgname")}
    FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT g.tgisinternal AND ${managed} AND ${notExtensionRelation("c")}`;
};

/** The `n` and `a` dependencies of the rows of every unit, on any catalog object. */
const referencesQuery = (): string => `
  WITH address AS (${unitAddresses()})
  SELECT DISTINCT a.unit, d.classid = 'pg_rewrite'::regclass AS "fromView",
    d.refclassid::regclass::text AS catalog, d.refobjid::text AS oid, d.refobjsubid AS "column"
  FROM pg_depend d
  JOIN address a ON a.classid = d.classid AND a.objid = d.objid
  WHERE d.deptype IN ('n', 'a')
  ORDER BY 1, 3, 4, 5`;

/** Each foreign key with the columns of the key it uses, the one of its index `conindid`. */
const foreignKeysQuery = `
  SELECT ${unitAddress("pg_class", "k.conrelid")} AS unit, k.confrelid::text AS relation,
    k.confkey::integer[] AS columns, x.indisprimary AS "primary",
    ARRAY(SELECT a.attname::text FROM generate_series(1, x.indnkeyatts) i(n)
      JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = x.indkey[i.n - 1]
      ORDER BY i.n) AS key
  FROM pg_constraint k JOIN pg_index x ON x.indexrelid = k.conindid
  WHERE k.contype = 'f'
  ORDER BY 1, k.conname`;

const viewTreesQuery = `
  SELECT ${unitAddress("pg_class", "r.ev_class")} AS unit, r.ev_action::text AS tree
  FROM pg_rewrite r WHERE r.rulename = '_RETURN' AND r.ev_class >= ${firstUnpinnedOid}`;

const oids = (values: ReadonlySet<string>): string => `ARRAY[${[...values].join(", ")}]::oid[]`;

const relationsQuery = (relations: ReadonlySet<string>): string => `
  SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS name, c.relkind::text AS kind,
    (SELECT json_agg(json_build_object('number', a.attnum, 'name', a.attname,
        'formatted', format_type(a.atttypid, a.atttypmod), 'dimensions', a.attndims,
        'notNull', a.attnotnull, 'type', a.atttypid::text) ORDER BY a.attnum)
      FROM pg_attribute a
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.oid = ANY(${oids(relations)})`;

const functionsQuery = (functions: ReadonlySet<string>): string => `
  SELECT p.oid::text AS oid, n.nspname AS schema, p.proname AS name, p.prokind::text AS kind,
    p.provolatile::text AS volatility, p.proretset AS "returnsSet",
    p.pronargdefaults AS "defaultCount", p.proargmodes::text[] AS modes,
    p.proargtypes::oid[]::text[] AS arguments, p.prorettype::text AS result
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE p.oid = ANY(${oids(functions)})`;

/** Each type, described by its element type when it is an array type. */
const typesQuery = (types: ReadonlySet<string>): string => `
  SELECT t.oid::text AS oid, format_type(t.oid, NULL) AS formatted, base.oid::text AS base,
    n.nspname AS schema, base.typname AS name, base.typtype::text AS kind,
    ${enumTypeOf("t.oid")} AS "enumType", ${extensionTypeOf("t.oid")} AS "extensionType",
    ARRAY(SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = base.oid
      ORDER BY e.enumsortorder) AS labels
  FROM pg_type t
  LEFT JOIN pg_type element ON element.oid = t.typelem AND element.typarray = t.oid
  JOIN pg_type base ON base.oid = COALESCE(element.oid, t.oid)
  JOIN pg_namespace n ON n.oid = base.typnamespace
  WHERE t.oid = ANY(${oids(types)})`;

const membersQuery = `
  SELECT m.classid::regclass::text AS catalog, m.objid::text AS oid, e.extname AS extension
  FROM pg_depend m JOIN pg_extension e ON e.oid = m.refobjid
  WHERE m.refclassid = 'pg_extension'::regclass AND m.deptype = 'e'`;

const extensionsQuery = `
  SELECT e.extname AS name, n.nspname AS schema
  FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace`;

interface ReferenceRow {
  readonly catalog: string;
  readonly column: number;
  readonly fromView: boolean;
  readonly oid: string;
  readonly unit: string;
}

interface ForeignKeyRow {
  readonly columns: readonly number[];
  readonly key: readonly string[];
  readonly primary: boolean;
  readonly relation: string;
  readonly unit: string;
}

interface ColumnRow {
  readonly dimensions: number;
  readonly formatted: string;
  readonly name: string;
  readonly notNull: boolean;
  readonly number: number;
  readonly type: string;
}

interface RelationRow {
  readonly columns: readonly ColumnRow[] | null;
  readonly kind: string;
  readonly name: string;
  readonly oid: string;
  readonly schema: string;
}

interface FunctionRow {
  readonly arguments: readonly string[];
  readonly defaultCount: number;
  readonly kind: string;
  readonly modes: readonly string[] | null;
  readonly name: string;
  readonly oid: string;
  readonly result: string;
  readonly returnsSet: boolean;
  readonly schema: string;
  readonly volatility: string;
}

interface TypeRow {
  readonly base: string;
  readonly enumType: unknown;
  readonly extensionType: unknown;
  readonly formatted: string;
  readonly kind: string;
  readonly labels: readonly string[];
  readonly name: string;
  readonly oid: string;
  readonly schema: string;
}

/** An external object that units reference: refused, or declared with what it needs itself. */
interface External {
  readonly declaration?:
    | { readonly column: ColumnRow; readonly model: DatabaseColumn; readonly relation: string }
    | { readonly enum: DatabaseEnum }
    | { readonly extension: string }
    | { readonly function: DatabaseFunction }
    | { readonly table: RelationRow };
  readonly refusal?: Refusal;
  readonly requires: readonly string[];
}

const unmodeledModes: Readonly<Record<string, string>> = {
  b: "with an INOUT argument",
  o: "with an OUT argument",
  t: "with RETURNS TABLE",
  v: "with a VARIADIC argument",
};

const isUserSchema = (schema: string): boolean =>
  !schema.startsWith("pg_") && schema !== "information_schema";

const byKey =
  <A>(key: (item: A) => string) =>
  (left: A, right: A): number =>
    key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;

const rowsOf = <A>(session: PostgresSession, what: string, sql: string) =>
  Effect.map(catalogQuery(session, what, sql), (rows) => rows as unknown as readonly A[]);

const indexed = <A extends { readonly oid: string }>(rows: readonly A[]) =>
  new Map(rows.map((row) => [row.oid, row]));

/** Reads the catalog rows of the references of the units that `omitted` does not hold. */
const readReferences = (
  session: PostgresSession,
  scope: readonly string[],
  omitted: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const units = new Map(
      (yield* rowsOf<{ kind: string; name: string; unit: string }>(
        session,
        "managed units",
        unitsQuery(scope),
      ))
        .filter(({ unit }) => !omitted.has(unit))
        .map(({ kind, name, unit }) => [unit, { kind, name }]),
    );
    const kept = <A extends { readonly unit: string }>(rows: readonly A[]) =>
      rows.filter(({ unit }) => units.has(unit));
    const references = kept(yield* rowsOf<ReferenceRow>(session, "references", referencesQuery()));
    const foreignKeys = kept(
      yield* rowsOf<ForeignKeyRow>(session, "referenced keys", foreignKeysQuery),
    );
    const pinned = kept(
      yield* rowsOf<{ tree: string; unit: string }>(session, "view queries", viewTreesQuery),
    ).flatMap(({ tree, unit }) => pinnedReads(tree).map((read) => ({ ...read, unit })));
    const referenced = (catalog: string) =>
      references.filter((row) => row.catalog === catalog).map((row) => row.oid);
    const relations = indexed(
      yield* rowsOf<RelationRow>(
        session,
        "referenced relations",
        relationsQuery(
          new Set([
            ...referenced("pg_class"),
            ...foreignKeys.map((row) => row.relation),
            ...pinned.map((row) => row.relation),
          ]),
        ),
      ),
    );
    const functions = indexed(
      yield* rowsOf<FunctionRow>(
        session,
        "referenced functions",
        functionsQuery(new Set(referenced("pg_proc"))),
      ),
    );
    const types = indexed(
      yield* rowsOf<TypeRow>(
        session,
        "referenced types",
        typesQuery(
          new Set([
            ...referenced("pg_type"),
            ...[...relations.values()]
              .filter(({ schema }) => !scope.includes(schema))
              .flatMap((row) => (row.columns ?? []).map((column) => column.type)),
            ...[...functions.values()].flatMap((row) => [...row.arguments, row.result]),
          ]),
        ),
      ),
    );
    const members = new Map(
      (yield* rowsOf<{ catalog: string; extension: string; oid: string }>(
        session,
        "extension members",
        membersQuery,
      )).map((row) => [`${row.catalog}:${row.oid}`, row.extension]),
    );
    const extensions = new Map(
      (yield* rowsOf<{ name: string; schema: string }>(session, "extensions", extensionsQuery)).map(
        (row) => [row.name, row.schema],
      ),
    );
    return {
      extensions,
      foreignKeys,
      functions,
      members,
      pinned,
      references,
      relations,
      types,
      units,
    };
  });

type Catalog = Effect.Success<ReturnType<typeof readReferences>>;

/** The external objects that each unit references, and what each of them needs. */
const resolve = (catalog: Catalog, scope: readonly string[]) => {
  const externals = new Map<string, External>();
  const add = (id: string, build: () => External): readonly string[] => {
    if (!externals.has(id)) {
      externals.set(id, build());
    }
    return [id];
  };
  const refused = (id: string, kind: string, name: string, suffix?: string): External => ({
    refusal: {
      category: "unsupported",
      kind,
      name,
      ...(suffix === undefined ? {} : { suffix }),
      unit: id,
    },
    requires: [],
  });
  const refuse = (id: string, kind: string, name: string, suffix?: string) =>
    add(id, () => refused(id, kind, name, suffix));

  /** An extension installed outside the scope; one in its fixed schema is managed (ADR 0073 15.3). */
  const extension = (name: string): readonly string[] => {
    const schema = catalog.extensions.get(name)!;
    if (fixedExtensionSchema(name) === schema || scope.includes(schema)) {
      return [];
    }
    const id = `extension:${name}`;
    return extensionByName(name) === undefined
      ? refuse(id, "external extension", name)
      : add(id, () => ({ declaration: { extension: name }, requires: [] }));
  };

  const type = (oid: string): readonly string[] => {
    const row = catalog.types.get(oid)!;
    const owner = catalog.members.get(`pg_type:${row.base}`);
    if (owner !== undefined) {
      return extension(owner);
    }
    if (scope.includes(row.schema) || !isUserSchema(row.schema)) {
      return [];
    }
    const id = `type:${row.base}`;
    const name = `${row.schema}.${row.name}`;
    return row.kind === "e"
      ? add(id, () => ({
          declaration: {
            enum: {
              identity: { name: row.name, schema: row.schema },
              name: row.name,
              values: [...row.labels],
            },
          },
          requires: [],
        }))
      : refuse(id, "external type", name);
  };

  /** An external relation as a view or a foreign key reads it: itself, then the columns. */
  const relation = (oid: string, columns: readonly number[]): readonly string[] => {
    const row = catalog.relations.get(oid)!;
    if (scope.includes(row.schema)) {
      return [];
    }
    const id = `relation:${oid}`;
    const name = `${row.schema}.${row.name}`;
    if (row.kind !== "r" && row.kind !== "p") {
      return refuse(id, row.kind === "S" ? "external sequence" : "external view", name);
    }
    add(id, () => ({ declaration: { table: row }, requires: [] }));
    return [
      id,
      ...(row.columns ?? [])
        .filter((column) => columns.includes(column.number))
        .flatMap((column) => {
          const key = `column:${oid}:${column.number}`;
          return add(key, () => {
            const found = catalog.types.get(column.type)!;
            const requires = type(column.type);
            const dataType = liveType(
              column.formatted,
              column.dimensions,
              found.extensionType,
              found.enumType,
            );
            if (dataType === undefined) {
              // A refused type or extension already names why.
              return requires.some((item) => externals.get(item)!.refusal !== undefined)
                ? { requires }
                : refused(
                    key,
                    `external column type ${column.formatted}`,
                    `${name}.${column.name}`,
                  );
            }
            return {
              declaration: {
                column,
                model: {
                  constraints: column.notNull ? [{ kind: "NotNull", properties: {} }] : [],
                  dataType: dataType as unknown as SchemaValue,
                  key: column.name,
                  name: column.name,
                },
                relation: oid,
              },
              requires,
            };
          });
        }),
    ];
  };

  const externalFunction = (oid: string): readonly string[] => {
    const row = catalog.functions.get(oid)!;
    if (scope.includes(row.schema) || !isUserSchema(row.schema)) {
      return [];
    }
    const id = `function:${oid}`;
    return add(id, () => {
      const refuseFunction = (suffix: string) =>
        refused(id, "external function", `${row.schema}.${row.name}`, suffix);
      if (row.kind !== "f") {
        return refuseFunction(`of kind ${functionKinds[row.kind] ?? row.kind}`);
      }
      const mode = row.modes?.find((item) => item !== "i");
      if (mode !== undefined) {
        return refuseFunction(unmodeledModes[mode]!);
      }
      if (row.defaultCount > 0) {
        return refuseFunction("with argument defaults");
      }
      const dataType = (item: string) => {
        const found = catalog.types.get(item)!;
        return liveType(found.formatted, 0, found.extensionType, found.enumType);
      };
      const unlisted = row.arguments.find((item) => dataType(item) === undefined);
      if (unlisted !== undefined) {
        return refuseFunction(`with argument type ${catalog.types.get(unlisted)!.formatted}`);
      }
      const { formatted, schema } = catalog.types.get(row.result)!;
      const special = schema === "pg_catalog" && (formatted === "trigger" || formatted === "void");
      const result = special ? { name: formatted } : dataType(row.result);
      if (result === undefined) {
        return refuseFunction(`with result type ${formatted}`);
      }
      return {
        declaration: {
          function: {
            definition: {
              returns: {
                type: result as unknown as SchemaValue,
                ...(row.returnsSet ? { setOf: true } : {}),
              },
              ...(row.volatility === "i" ? { volatility: "immutable" } : {}),
              ...(row.volatility === "s" ? { volatility: "stable" } : {}),
            },
            identity: { name: row.name, schema: row.schema },
            name: row.name,
            signature: row.arguments.map((item) => dataType(item) as unknown as SchemaValue),
          },
        },
        requires: [...row.arguments, ...(special ? [] : [row.result])].flatMap(type),
      };
    });
  };

  const referenced = (row: ReferenceRow): readonly string[] => {
    if (row.catalog === "pg_class") {
      // Views read relations; elsewhere only a sequence is referenced as a relation.
      return row.fromView || catalog.relations.get(row.oid)!.kind === "S"
        ? relation(row.oid, [row.column])
        : [];
    }
    if (row.catalog === "pg_type") {
      return type(row.oid);
    }
    const owner = catalog.members.get(`${row.catalog}:${row.oid}`);
    if (owner !== undefined) {
      return extension(owner);
    }
    return row.catalog === "pg_proc" ? externalFunction(row.oid) : [];
  };

  const requirements = new Map<string, Set<string>>();
  const require = (unit: string, ids: readonly string[]) => {
    const found = requirements.get(unit) ?? new Set();
    ids.forEach((id) => found.add(id));
    requirements.set(unit, found);
  };
  for (const row of catalog.references) {
    require(row.unit, referenced(row));
  }
  for (const row of catalog.pinned) {
    require(row.unit, relation(row.relation, row.columns));
  }
  for (const row of catalog.foreignKeys) {
    require(row.unit, relation(row.relation, row.columns));
  }

  /** `ids` and everything they need; a refused object needs nothing. */
  const closure = (ids: Iterable<string>): ReadonlySet<string> => {
    const found = new Set(ids);
    for (const id of found) {
      externals.get(id)!.requires.forEach((item) => found.add(item));
    }
    return found;
  };
  return { closure, externals, requirements };
};

/**
 * The roles that the owners, access lists, default privileges and user mappings of `model` name,
 * predefined ones apart, by name (ADR 0074 planner decision J8). The model never names the
 * connected role.
 */
export const externalRoles = (model: DatabaseSchema): readonly { readonly name: string }[] => {
  const names = new Set<string>();
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null) {
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === "postgresql:owner" && typeof item === "string") {
        names.add(item);
      } else {
        visit(item);
      }
    }
  };
  visit(model);
  for (const { definition } of model.collations ?? []) {
    if (typeof definition["owner"] === "string") {
      names.add(definition["owner"]);
    }
  }
  for (const item of model.foreignData ?? []) {
    if (item.kind === "userMapping" && item.role !== "CURRENT_USER" && item.role !== "PUBLIC") {
      names.add(item.role);
    }
  }
  const defaults = model.defaultPrivileges ?? [];
  const items = [...(model.privileges ?? []), ...defaults].flatMap((list) => list.items);
  for (const role of [
    ...defaults.map((entry) => entry.role),
    ...items.flatMap(({ grantee, grantor }) => [grantee, grantor]),
  ]) {
    if (role !== "CURRENT_USER" && role !== "public") {
      names.add(role);
    }
  }
  const predefined = new Set(builtinRoles());
  return [...names]
    .filter((name) => !predefined.has(name))
    .toSorted(compareCodePoints)
    .map((name) => ({ name }));
};

/**
 * The tablespaces that the tables, materialized views and indexes of `model` name, by name
 * (ADR 0074 planner decision J8). The model never names `pg_default`.
 */
export const externalTablespaces = (
  model: DatabaseSchema,
): readonly { readonly name: string }[] => {
  const options = [...model.tables, ...(model.views ?? [])].flatMap((relation) => [
    relation.options,
    ...((relation.options?.["postgresql:indexes"] ?? []) as unknown as DatabaseIndex[]).map(
      (index) => index.options,
    ),
  ]);
  const found = [
    ...options.map((item) => item?.["postgresql:tablespace"]),
    ...model.tables.flatMap((table) => [
      ...(table.indexes ?? []).map((index) => index.options?.["postgresql:tablespace"]),
      // The index of a key.
      ...table.constraints.map((item) => item.properties["tablespace"]),
      ...table.columns.flatMap((column) =>
        column.constraints.map((item) => item.properties["tablespace"]),
      ),
    ]),
  ];
  return [...new Set(found.filter((name) => typeof name === "string"))]
    .toSorted(compareCodePoints)
    .map((name) => ({ name }));
};

/** The declarations of the externals that the units of `units` need. */
const declarations = (
  catalog: Catalog,
  resolved: ReturnType<typeof resolve>,
  units: ReadonlySet<string>,
): DatabaseExternals => {
  const needed = resolved.closure(
    [...resolved.requirements].filter(([unit]) => units.has(unit)).flatMap(([, ids]) => [...ids]),
  );
  const found = [...needed].flatMap((id) => {
    const { declaration } = resolved.externals.get(id)!;
    return declaration === undefined ? [] : [declaration];
  });
  const columns = found.flatMap((item) => ("column" in item ? [item] : []));
  const keys = catalog.foreignKeys.filter((row) => units.has(row.unit));
  const tables = found
    .flatMap((item) => ("table" in item ? [item.table] : []))
    .map((row): DatabaseTable => {
      const used = keys
        .filter((key) => key.relation === row.oid)
        .map((key): Constraint => ({
          kind: key.primary ? "PrimaryKey" : "Unique",
          properties: { columns: [...key.key] },
        }));
      // The primary key first, then the unique keys in the order of their columns.
      const constraints = [
        ...new Map(used.map((item) => [JSON.stringify([item.kind, item.properties]), item])),
      ]
        .toSorted(
          ([left, a], [right, b]) =>
            Number(b.kind === "PrimaryKey") - Number(a.kind === "PrimaryKey") ||
            byKey<string>((key) => key)(left, right),
        )
        .map(([, constraint]) => constraint);
      return {
        columns: columns
          .filter((item) => item.relation === row.oid)
          .toSorted((left, right) => left.column.number - right.column.number)
          .map((item) => item.model),
        constraints,
        identity: { name: row.name, schema: row.schema },
        name: row.name,
        options: {},
      };
    })
    .toSorted(byKey((table) => tableKey(table.identity)));
  const functions = found
    .flatMap((item) => ("function" in item ? [item.function] : []))
    .toSorted(byKey(functionKey));
  const enums = found
    .flatMap((item) => ("enum" in item ? [item.enum] : []))
    .toSorted(byKey((item) => tableKey(item.identity)));
  const extensions = found
    .flatMap((item): DatabaseExtension[] =>
      "extension" in item
        ? [{ name: item.extension, schema: catalog.extensions.get(item.extension)! }]
        : [],
    )
    .toSorted(byKey((item) => item.name));
  return {
    ...(enums.length ? { enums } : {}),
    ...(extensions.length ? { extensions } : {}),
    ...(functions.length ? { functions } : {}),
    ...(tables.length ? { tables } : {}),
  };
};

/**
 * The external objects (ADR 0031 Decision 8) that the units of the managed namespaces `scope`
 * reference, apart from the units `omitted` already holds, by address. An object that cannot be
 * declared is omitted with the units that depend on it, transitively. Must run in the transaction
 * of the inspection.
 */
export const inspectExternalReferences = (
  session: PostgresSession,
  scope: readonly string[],
  omitted: ReadonlySet<string>,
): Effect.Effect<ExternalReferences, PostgresExecutionError> =>
  Effect.gen(function* () {
    const catalog = yield* readReferences(session, scope, omitted);
    const resolved = resolve(catalog, scope);
    const refusals = new Map<string, Refusal>();
    const edges: UnitDependency[] = [];
    for (const [unit, ids] of resolved.requirements) {
      for (const id of resolved.closure(ids)) {
        const { refusal } = resolved.externals.get(id)!;
        if (refusal !== undefined) {
          refusals.set(id, refusal);
          edges.push({ dependent: unit, referenced: id });
        }
      }
    }
    const dependents = dependentUnits([...refusals.values()], catalog.units, [
      ...edges,
      ...(yield* readDependencies(session)),
    ]);
    const kept = new Set([...catalog.units.keys()].filter((unit) => !dependents.has(unit)));
    return {
      externals: declarations(catalog, resolved, kept),
      omitted: sortExtractOmissions([
        ...[...refusals.values()].map(omissionOfRefusal),
        ...dependents.values(),
      ]),
      units: new Set(dependents.keys()),
    };
  });
