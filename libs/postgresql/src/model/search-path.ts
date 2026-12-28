// Name resolution under another `search_path` than the start value (ADR 0075 Decision 5.4, planner
// decisions S7, S8 and S12 of PGS-03): a statement is rewritten to its qualified form before replay
// reads it, so the resolvers know one rule, `public` for a name without schema.
import { NotModelledYet, tableKey } from "@uncutsql/core";
import type { DatabaseExternals } from "@uncutsql/core";
import { taggedNodes } from "@uncutsql/core/utils";

import type { ExplainableStatement } from "../codecs/explain.ts";
import type { Statement } from "../codecs/schema.ts";
import { isCatalogRowType } from "../codecs/type-name.ts";
import { identitySequenceOf } from "../migration/names.ts";
import { holderOfName } from "./alterations.ts";
import { builtinTypes } from "./builtin-catalog.ts";
import { extensionRelation, extensionType } from "./extensions/catalog.ts";
import { extensionSchema, fixedExtensionSchema } from "./extensions/declarations.ts";
import { defaultNamespace, identityOfKey, predefinedNamespaces } from "./identity.ts";
import { lookup } from "./path-lookup.ts";
import type { LookupScope } from "./path-lookup.ts";
import { rangeOfMultirange } from "./range-types.ts";
import { schemaName } from "./schema-elements.ts";
import { sessionSettingsOf } from "./session-settings.ts";
import { qualifyNames } from "./statement-names.ts";
import type { NameKind } from "./statement-names.ts";
import { temporarySchema } from "./temporary-tables.ts";
import type { Temporaries, TemporarySequences } from "./temporary-tables.ts";
import type { TransactionPosition } from "./transactions.ts";

const catalogSchema = "pg_catalog";
const informationSchema = "information_schema";

const words = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/));

/** The relations of `information_schema`, checked natively. */
export const informationSchemaRelations: ReadonlySet<string> = words(`_pg_foreign_data_wrappers
  _pg_foreign_servers _pg_foreign_table_columns _pg_foreign_tables _pg_user_mappings
  administrable_role_authorizations applicable_roles attributes character_sets
  check_constraint_routine_usage check_constraints collation_character_set_applicability collations
  column_column_usage column_domain_usage column_options column_privileges column_udt_usage columns
  constraint_column_usage constraint_table_usage data_type_privileges domain_constraints
  domain_udt_usage domains element_types enabled_roles foreign_data_wrapper_options
  foreign_data_wrappers foreign_server_options foreign_servers foreign_table_options foreign_tables
  information_schema_catalog_name key_column_usage parameters referential_constraints
  role_column_grants role_routine_grants role_table_grants role_udt_grants role_usage_grants
  routine_column_usage routine_privileges routine_routine_usage routine_sequence_usage
  routine_table_usage routines schemata sequences sql_features sql_implementation_info sql_parts
  sql_sizing table_constraints table_privileges tables transforms triggered_update_columns triggers
  udt_privileges usage_privileges user_defined_types user_mapping_options user_mappings
  view_column_usage view_routine_usage view_table_usage views`);

/** Its domains, checked natively. */
export const informationSchemaDomains: ReadonlySet<string> = words(
  "cardinal_number character_data sql_identifier time_stamp yes_or_no",
);

/** The schemas every session has beside the declared ones. */
export const systemSchemas: ReadonlySet<string> = new Set([
  catalogSchema,
  informationSchema,
  "pg_toast",
  temporarySchema,
]);

/** The schemas `search_path` lists, without `"$user"`: the migration role has no name. */
export type SearchPath = readonly string[];

/**
 * The path each statement sees, `undefined` where it is the start value; `undefined` when no
 * statement sees another one. A value that is not known is refused where it is set.
 */
export const searchPathsOf = (
  statements: readonly Statement[],
  transactions: readonly TransactionPosition[],
): readonly (SearchPath | undefined)[] | undefined => {
  const settings = sessionSettingsOf(statements, transactions);
  const paths = statements.map((_, position): SearchPath | undefined => {
    const value = settings.at(position).get("search_path");
    if (typeof value !== "string") {
      return undefined;
    }
    const listed = (JSON.parse(value) as readonly string[]).filter((name) => name !== "$user");
    return listed.length === 1 && listed[0] === defaultNamespace ? undefined : listed;
  });
  return paths.some((path) => path !== undefined) ? paths : undefined;
};

/** What replay holds before the statement, which its names resolve against. */
export interface PathScope extends LookupScope {
  /** The external enums, by `tableKey`. */
  readonly externalTypes: ReadonlyMap<string, unknown>;
  readonly namespaces: { readonly has: (name: string) => boolean };
  readonly temporaries: Temporaries;
  readonly temporarySequences: TemporarySequences;
}

/** The first schema of the path that exists, where an object without schema is created. */
const creationSchema = (
  path: SearchPath,
  exists: (schema: string) => boolean,
): string | undefined => path.find((schema) => systemSchemas.has(schema) || exists(schema));

/** Whether a schema is declared, or an external object is in it. */
const schemaExists = (scope: PathScope, schema: string): boolean =>
  scope.namespaces.has(schema) ||
  scope.extensions.some((item) => extensionSchema(item) === schema) ||
  scope.structure.externalTables.some((item) => item.identity.schema === schema) ||
  scope.structure.declaredExternalFunctions.some((item) => item.identity.schema === schema) ||
  [...scope.externalTypes.keys()].some((key) => identityOfKey(key).schema === schema);

/** Whether an extension declared in `schema` provides an object, by the name of its extension. */
const provides = (scope: PathScope, extension: string | undefined, schema: string): boolean =>
  extension !== undefined &&
  scope.extensions.some((item) => item.name === extension && extensionSchema(item) === schema);

/** Whether `schema` has a relation of the name, of any kind: `pg_class` holds one per name. */
const hasRelation = (scope: PathScope, schema: string, name: string): boolean => {
  if (schema === temporarySchema) {
    return scope.temporaries.has(name) || scope.temporarySequences.has(name);
  }
  if (schema === catalogSchema) {
    return isCatalogRowType(name);
  }
  if (schema === informationSchema) {
    return informationSchemaRelations.has(name);
  }
  const { structure } = scope;
  const key = tableKey({ name, schema });
  return (
    holderOfName(structure, { name, schema }) !== undefined ||
    identitySequenceOf(structure.relations.values(), key) !== undefined ||
    structure.types?.get(key)?.kind === "composite" ||
    provides(scope, extensionRelation(name)?.extension.name, schema)
  );
};

/** Whether `schema` has a type of the name that is not built in, the row types of its relations included. */
const hasType = (scope: PathScope, schema: string, name: string): boolean => {
  if (schema === temporarySchema) {
    return scope.temporaries.has(name);
  }
  if (schema === informationSchema) {
    return informationSchemaDomains.has(name) || informationSchemaRelations.has(name);
  }
  const { structure } = scope;
  const key = tableKey({ name, schema });
  return (
    provides(scope, extensionType(name)?.extension.name, schema) ||
    structure.enums.has(key) ||
    structure.domains?.has(key) === true ||
    structure.types?.has(key) === true ||
    rangeOfMultirange(structure.types?.values() ?? [], key) !== undefined ||
    scope.externalTypes.has(key) ||
    structure.relations.has(key) ||
    structure.views.has(key) ||
    structure.externalTables.some((item) => tableKey(item.identity) === key)
  );
};

/** The schemas a relation or type name is searched in, in order (`recomputeNamespacePath`). */
export const searched = (path: SearchPath): readonly string[] => [
  ...[temporarySchema, catalogSchema].filter((schema) => !path.includes(schema)),
  ...path,
];

/** Whether the path lists `pg_catalog` after another schema, whose objects then hide the built-in ones. */
const isLate = (path: SearchPath): boolean => path.indexOf(catalogSchema) > 0;

const builtinTypeNames = (): ReadonlySet<string> => new Set(builtinTypes().map(({ name }) => name));

/** A type of a schema listed before `pg_catalog` that has the name of a built-in one. */
const hidesBuiltinType = (scope: PathScope, path: SearchPath, name: string): boolean => {
  const before = isLate(path) ? path.slice(0, path.indexOf(catalogSchema)) : [];
  if (before.length === 0 || !builtinTypeNames().has(name)) {
    return false;
  }
  const { domains, enums, types } = scope.structure;
  return [...enums.values(), ...(domains?.values() ?? []), ...(types?.values() ?? [])].some(
    ({ identity }) => before.includes(identity.schema!) && identity.name === name,
  );
};

/**
 * `statement` as PostgreSQL runs it when its creation schema is `pg_temp`: a relation written
 * without `TEMPORARY` is temporary (`RangeVarAdjustRelationPersistence`).
 */
const asTemporary = (statement: Statement): Statement => {
  switch (statement._tag) {
    case "CreateSequence":
      return statement.schema === undefined && statement.persistence === undefined
        ? { ...statement, persistence: "TEMPORARY" }
        : statement;
    case "CreateTable":
      return statement.schema === undefined && statement.unlogged !== true
        ? { _tag: "CreateTemporaryTable", table: statement }
        : statement;
    case "CreateTableAs":
      return statement.schema === undefined && statement.persistence === undefined
        ? { ...statement, persistence: "TEMP" }
        : statement;
    case "CreateView":
      return statement.schema === undefined && statement.materialized !== true
        ? { ...statement, temporary: true }
        : statement;
    case "QueryStatement": {
      const { body } = statement.query;
      return body._tag === "SelectCore" &&
        body.into !== undefined &&
        body.into.schema === undefined &&
        body.into.persistence === undefined
        ? {
            ...statement,
            query: {
              ...statement.query,
              body: { ...body, into: { ...body.into, persistence: "TEMP" } },
            },
          }
        : statement;
    }
    default:
      return statement;
  }
};

/** What the engine refuses to create in a system schema, or what the model cannot hold there. */
const systemCreation = (
  statement: Statement,
  kind: NameKind,
  name: string,
  schema: string,
): PathProblem => {
  const relation = kind === "relation" || statement._tag === "CreateCompositeType";
  if (relation && schema === catalogSchema) {
    return {
      code: "IncompatibleChange",
      message: `permission denied to create "${schema}.${name}"`,
    };
  }
  if (schema === temporarySchema) {
    if (kind === "extension") {
      return {
        code: "IncompatibleChange",
        message: `unacceptable extension schema name "${schema}"`,
      };
    }
    if (
      relation &&
      !(statement._tag === "CreateView" || statement._tag === "CreateCompositeType")
    ) {
      return {
        code: "IncompatibleChange",
        message: "only temporary relations may be created in temporary schemas",
      };
    }
  }
  return {
    code: NotModelledYet,
    message: `the creation of ${kind} ${name} in ${schema} is not modelled yet`,
  };
};

/** Why a statement is not replayed. */
export interface PathProblem {
  readonly code: string;
  readonly message: string;
}

/** PostgreSQL's 3F000 for an unqualified `CREATE` when no schema of the path exists. */
export const noSchemaSelected = "no schema has been selected to create in";

/** `statement` with its names in the schemas PostgreSQL finds or creates them in, or why not. */
export const inSearchPath = (
  written: Statement,
  path: SearchPath,
  scope: PathScope,
): PathProblem | { readonly statement: Statement } => {
  // Its elements are statements of their own, after it; `DECLARE EXTERNAL` runs nothing.
  if (written._tag === "CreateSchema" || written._tag.startsWith("DeclareExternal")) {
    return { statement: written };
  }
  if (written._tag === "Explain") {
    const found = inSearchPath(written.statement as Statement, path, scope);
    return "code" in found
      ? found
      : { statement: { ...written, statement: found.statement as ExplainableStatement } };
  }
  const creation = creationSchema(path, (name) => schemaExists(scope, name));
  const statement = creation === temporarySchema ? asTemporary(written) : written;
  const problems: PathProblem[] = [];
  // `public` is what a name without schema means to the resolvers, unless a temporary object, which
  // they look up first, has the name.
  const asRead = (schema: string, name: string) =>
    schema === defaultNamespace && !hasRelation(scope, temporarySchema, name) ? undefined : schema;
  const find = (
    name: string,
    has: (scope: PathScope, schema: string, name: string) => boolean,
  ): string | undefined => {
    for (const schema of searched(path)) {
      if (has(scope, schema, name)) {
        return asRead(schema, name);
      }
    }
    // Never read from `public`, outside the path.
    return asRead(path[0] ?? catalogSchema, name);
  };
  /** The schema of a routine, an operator or another object that is no relation or type. */
  const other = (
    kind: NameKind,
    name: string,
    node: Readonly<Record<string, unknown>> | undefined,
  ): string | undefined => {
    const order = searched(path).filter((schema) => schema !== temporarySchema);
    const found = lookup(scope, order, kind, name, node);
    const ambiguous = (schemas: readonly string[]) => {
      problems.push({
        code: "AmbiguousFunctionCall",
        message: `${kind} ${name} is ambiguous: replay cannot choose between those of ${schemas.join(" and ")}; write its schema`,
      });
      return undefined;
    };
    if ("ambiguous" in found) {
      // Between `pg_catalog` and `public` the start value's rule reads the name without a schema.
      return found.ambiguous.every(
        (schema) => schema === catalogSchema || schema === defaultNamespace,
      )
        ? undefined
        : ambiguous(found.ambiguous);
    }
    // `a(c)` of one argument may be the field selection `(c).a`.
    if (
      found.schema === undefined &&
      node?.["_tag"] === "FunctionCall" &&
      (node["arguments"] as { readonly length: number }).length === 1 &&
      ![...scope.structure.functions.values()].some((fn) => fn.name === name)
    ) {
      return undefined;
    }
    const schema = found.schema ?? path[0] ?? catalogSchema;
    const signed = kind === "function" || kind === "operator";
    // A keyword form looks its operator up by name and cannot write a schema.
    if (kind === "operator" && node === undefined) {
      return schema === catalogSchema || schema === defaultNamespace
        ? undefined
        : ambiguous([schema, catalogSchema]);
    }
    const alsoIn = (other: string) => "schema" in lookup(scope, [other], kind, name);
    if (schema === catalogSchema) {
      // Written bare, it would be read as the one of `public`, outside the path.
      return signed && alsoIn(defaultNamespace) ? catalogSchema : undefined;
    }
    return schema === defaultNamespace && !alsoIn(catalogSchema) ? undefined : schema;
  };
  const current = (none: string): string | undefined => {
    if (creation === undefined) {
      problems.push({ code: "UndeclaredNamespace", message: none });
    }
    return creation;
  };
  const qualified = qualifyNames(statement, {
    created: (kind, name) => {
      if (kind === "extension" && fixedExtensionSchema(name) !== undefined) {
        return undefined;
      }
      const schema = current(noSchemaSelected);
      if (schema !== undefined && systemSchemas.has(schema)) {
        problems.push(systemCreation(statement, kind, name, schema));
      }
      return schema === defaultNamespace && kind !== "multirange type" ? undefined : schema;
    },
    current: () => current("no schema has been selected for CURRENT_SCHEMA"),
    named: (kind, name, node) => {
      switch (kind) {
        case "relation":
          return find(name, hasRelation);
        case "type":
          return find(name, hasType);
        case "built-in type": {
          // The AST does not tell `text` from `pg_catalog.text`.
          if (hidesBuiltinType(scope, path, name)) {
            problems.push({
              code: NotModelledYet,
              message: `the built-in type name ${name} beside a type of that name that hides it is not modelled yet: give the other type its schema`,
            });
          }
          return undefined;
        }
        default:
          return other(kind, name, node);
      }
    },
  });
  if (problems.length > 0) {
    return problems[0]!;
  }
  // A view that reads a temporary relation is temporary: it is not created in the path.
  return {
    statement:
      statement._tag === "CreateView" &&
      statement.schema === undefined &&
      statement.temporary !== true &&
      taggedNodes((qualified as typeof statement).query, "TableReference").some(
        (reference) => reference["schema"] === temporarySchema,
      )
        ? { ...(qualified as typeof statement), schema: temporarySchema }
        : qualified,
  };
};

/** The schemas of the external objects a replay is given beside its statements. */
const externalSchemas = (externals: DatabaseExternals | undefined): readonly string[] => [
  ...[
    ...(externals?.enums ?? []),
    ...(externals?.functions ?? []),
    ...(externals?.tables ?? []),
  ].flatMap(({ identity }) => identity.schema ?? []),
  ...(externals?.extensions ?? []).map(extensionSchema),
];

/**
 * The statements with the names they create in their schema, for the scans of a whole document,
 * which read them before the walk (S8). The schemas that exist are the ones the statements give;
 * `DROP OWNED` is not followed. The other names stay as written.
 */
export const withCreatedNames = (
  statements: readonly Statement[],
  paths: readonly (SearchPath | undefined)[],
  transactions: readonly TransactionPosition[],
  externals: DatabaseExternals | undefined,
): readonly Statement[] => {
  let schemas = new Set([...predefinedNamespaces, ...externalSchemas(externals)]);
  /** The relations created so far, for the schema of an index: that of its table. */
  const created = new Set<string>();
  const saved = new Map<number, ReadonlySet<string>>();
  const held = new Map<number, ReadonlySet<string>>();
  return statements.map((written, position) => {
    const path = paths[position];
    let statement = written;
    if (
      path !== undefined &&
      written._tag !== "CreateSchema" &&
      !written._tag.startsWith("DeclareExternal")
    ) {
      const schema = creationSchema(path, (name) => schemas.has(name)) ?? path[0];
      statement = qualifyNames(written, {
        created: () => schema,
        named: (kind, name) =>
          written._tag === "CreateIndex" && kind === "relation"
            ? path.find((item) => created.has(tableKey({ name, schema: item })))
            : undefined,
      });
    }
    const { applies, committedBy, saved: saves, target } = transactions[position]!;
    switch (statement._tag) {
      case "AlterSchemaRename":
        schemas.delete(statement.name);
        schemas.add(statement.target);
        break;
      case "CommitPrepared":
        schemas = new Set([...schemas, ...(held.get(applies ?? -1) ?? [])]);
        break;
      case "CreateSchema":
        schemas.add(schemaName(statement) ?? defaultNamespace);
        break;
      case "CreateForeignTable":
      case "CreateTable":
      case "CreateTableAs":
      case "CreateView":
        created.add(
          tableKey({ name: statement.name, schema: statement.schema ?? defaultNamespace }),
        );
        break;
      case "DeclareExternalExtension":
      case "DeclareExternalFunction":
      case "DeclareExternalTable":
      case "DeclareExternalType":
        schemas.add(statement.schema ?? defaultNamespace);
        break;
      case "DropSchema":
        statement.schemas.forEach((name) => schemas.delete(name));
        break;
      case "PrepareTransaction":
      case "Rollback":
        if (statement._tag === "PrepareTransaction" && committedBy !== undefined) {
          held.set(position, new Set(schemas));
        }
        schemas = new Set(saved.get(target ?? -1) ?? schemas);
        break;
    }
    if (saves) {
      saved.set(position, new Set(schemas));
    }
    return statement;
  });
};
