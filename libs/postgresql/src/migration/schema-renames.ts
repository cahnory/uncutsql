// `ALTER SCHEMA old RENAME TO new` in `generate` (ADR 0061 Decision 6.2, "Schema renames and
// moves in `generate`"). Core has no rename question for namespaces: the lowering reads the table
// rename answers and the definitions, and rewrites the migration as if the schema had been renamed
// before it ran. The objects then follow the schema and are not written again.
import type {
  DatabaseMigration,
  DatabaseNamespace,
  DatabaseSchema,
  MigrationProcedure,
  SchemaValue,
} from "@uncutsql/core";
import { schemaValueEqual } from "@uncutsql/core";

import { isPredefined } from "../model/identity.ts";

/** The schema `from` that becomes `to`, and the migration and the before model that read it so. */
export interface SchemaRename {
  readonly before: DatabaseSchema;
  readonly from: string;
  readonly migration: DatabaseMigration;
  readonly to: string;
}

const namesSchema = (key: string): boolean => key === "schema" || key.endsWith("Schema");

/** A copy of `value` where every schema name `from` (under a `schema` key) reads `to`. */
const renamedIn = <T>(value: T, from: string, to: string): T => {
  const walk = (item: unknown): unknown => {
    if (Array.isArray(item)) {
      return item.map(walk);
    }
    if (item instanceof Map) {
      return new Map([...item].map(([key, entry]) => [key, walk(entry)]));
    }
    if (typeof item === "object" && item !== null) {
      return Object.fromEntries(
        Object.entries(item).map(([key, entry]) => [
          key,
          namesSchema(key) && entry === from ? to : walk(entry),
        ]),
      );
    }
    return item;
  };
  return walk(value) as T;
};

const equal = (left: unknown, right: unknown): boolean =>
  schemaValueEqual(left as SchemaValue, right as SchemaValue);

/** The objects of a model list that live in `schema`, by the schema their identity names. */
const inSchema = (
  items: readonly object[] | undefined,
  schema: string,
  of: (item: never) => string | undefined,
): readonly object[] => (items ?? []).filter((item) => of(item as never) === schema);

/** The lists of non-table objects that live in a schema, with the schema each one names. */
const members = (model: DatabaseSchema, schema: string): readonly object[] => {
  const identified = (item: { readonly identity: { readonly schema?: string } }) =>
    item.identity.schema;
  return [
    ...inSchema(model.views, schema, identified),
    ...inSchema(model.sequences, schema, identified),
    ...inSchema(model.functions, schema, identified),
    ...inSchema(model.enums, schema, identified),
    ...inSchema(model.types, schema, identified),
    ...inSchema(model.domains, schema, identified),
    ...inSchema(model.collations, schema, identified),
    // Statistics live in their own schema, and follow the rename of the schema of their table.
    ...(model.statistics ?? []).filter(
      (item) => item.identity.schema === schema || item.target.schema === schema,
    ),
    ...inSchema(model.extensions, schema, (item: { readonly schema?: string }) => item.schema),
    ...inSchema(
      model.triggers,
      schema,
      (item: { readonly identity: { readonly schema?: string }; readonly target?: unknown }) =>
        item.target === undefined
          ? item.identity.schema
          : (item.target as { readonly schema?: string }).schema,
    ),
  ];
};

const subjectOf = (procedure: MigrationProcedure): object | undefined => {
  switch (procedure._tag) {
    case "CreateView":
      return procedure.view;
    case "DropView":
      return procedure.view;
    case "CreateSequence":
    case "DropSequence":
      return procedure.sequence;
    case "CreateFunction":
    case "DropFunction":
      return procedure.function;
    case "CreateEnum":
    case "DropEnum":
      return procedure.enum;
    case "CreateType":
    case "DropType":
      return procedure.type;
    case "CreateDomain":
    case "DropDomain":
      return procedure.domain;
    case "CreateCollation":
    case "DropCollation":
      return procedure.collation;
    case "CreateExtension":
    case "DropExtension":
      return procedure.extension;
    case "CreateTrigger":
    case "DropTrigger":
      return procedure.trigger;
    case "CreateStatistics":
    case "DropStatistics":
      return procedure.statistics;
    default:
      return undefined;
  }
};

/** A procedure that changes an object that both sides hold, or `undefined`. */
const pairOf = (
  procedure: MigrationProcedure,
): { readonly after: unknown; readonly before: unknown } | undefined =>
  "before" in procedure &&
  "after" in procedure &&
  procedure._tag !== "AlterTable" &&
  procedure._tag !== "RenameTable" &&
  procedure._tag !== "AlterNamespace" &&
  procedure._tag !== "SetComment" &&
  procedure._tag !== "SetSecurityLabel" &&
  procedure._tag !== "SetPrivileges" &&
  procedure._tag !== "SetDefaultPrivileges"
    ? procedure
    : undefined;

/**
 * The rename of a schema that the migration holds, when the three conditions of ADR 0061
 * Decision 6.2 hold, or `undefined` (today's lowering): (i) exactly one namespace is removed and
 * one added; (ii) every table of the removed one is answered `rename` to the same name in the
 * added one; (iii) every other object of the removed one has a counterpart in the added one with
 * the same definition once the removed name is read as the added one. A schema that holds no
 * object is not paired: nothing shows that the two are one schema.
 */
export const schemaRename = (
  migration: DatabaseMigration,
  before: DatabaseSchema,
  after: DatabaseSchema,
): SchemaRename | undefined => {
  const removed = migration.procedures.flatMap((procedure) =>
    procedure._tag === "DropNamespace" ? [procedure.namespace] : [],
  );
  const added = migration.procedures.flatMap((procedure) =>
    procedure._tag === "CreateNamespace" ? [procedure.namespace] : [],
  );
  if (removed.length !== 1 || added.length !== 1) {
    return undefined;
  }
  const old = removed[0]!;
  const next = added[0]!;
  if (isPredefined(old) || isPredefined(next)) {
    return undefined;
  }
  const from = old.name;
  const to = next.name;
  const oldTables = before.tables.filter((table) => table.identity.schema === from);
  const moved = migration.procedures.flatMap((procedure) =>
    procedure._tag === "RenameTable" &&
    procedure.before.identity.schema === from &&
    procedure.after.identity.schema === to &&
    procedure.before.identity.name === procedure.after.identity.name
      ? [procedure.before.identity.name]
      : [],
  );
  if (oldTables.some((table) => !moved.includes(table.identity.name))) {
    return undefined;
  }
  const others = members(before, from);
  const counterparts = members(after, to);
  if (!oldTables.length && !others.length) {
    return undefined;
  }
  if (
    others.some(
      (item) => !counterparts.some((candidate) => equal(renamedIn(item, from, to), candidate)),
    )
  ) {
    return undefined;
  }
  const renamedNamespace = (namespace: DatabaseNamespace): DatabaseNamespace =>
    namespace.name === from ? { ...namespace, identity: { name: to }, name: to } : namespace;
  const renamedBefore: DatabaseSchema = {
    ...renamedIn(before, from, to),
    ...(before.namespaces === undefined
      ? {}
      : { namespaces: before.namespaces.map(renamedNamespace) }),
    // A schema is named by its own name in an access list, under no `schema` key.
    ...(before.privileges === undefined
      ? {}
      : {
          privileges: renamedIn(before.privileges, from, to).map((list) =>
            list.target.kind === "namespace" && list.target.identity.name === from
              ? { ...list, target: { ...list.target, identity: { name: to } } }
              : list,
          ),
        }),
  };
  const renamedOthers = others.map((item) => renamedIn(item, from, to));
  const kept: MigrationProcedure[] = [];
  const settled = renamedIn(migration, from, to);
  for (const procedure of settled.procedures) {
    const subject = subjectOf(procedure);
    if (procedure._tag === "DropNamespace" || procedure._tag === "CreateNamespace") {
      continue;
    }
    // The objects the removed schema held, and their counterparts: both follow the rename.
    if (subject !== undefined && renamedOthers.some((item) => equal(item, subject))) {
      continue;
    }
    const pair = pairOf(procedure);
    if (pair !== undefined && equal(pair.before, pair.after)) {
      continue;
    }
    if (procedure._tag === "RenameTable") {
      kept.push({ ...procedure, _tag: "AlterTable" });
      continue;
    }
    kept.push(procedure);
  }
  const renamedOld = renamedNamespace(old);
  if (!equal(renamedOld.options, next.options)) {
    kept.push({ _tag: "AlterNamespace", after: next, before: renamedOld });
  }
  if (renamedOld.comment !== next.comment) {
    kept.push({
      _tag: "SetComment",
      ...(next.comment === undefined ? {} : { after: next.comment }),
      ...(renamedOld.comment === undefined ? {} : { before: renamedOld.comment }),
      target: { identity: { name: to }, kind: "namespace" },
    });
  }
  return { before: renamedBefore, from, migration: { ...settled, procedures: kept }, to };
};
