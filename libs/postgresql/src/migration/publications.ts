// Publications in a migration (ADR 0073 Decision 2.5). A publication is written after its tables
// and the columns it lists, and dropped before them. PostgreSQL changes in place the members
// (`ALTER PUBLICATION … ADD | DROP`), the parameters (`SET (…)`) and the owner; a switch to or from
// `FOR ALL TABLES` is another publication: a drop and a create. A table that goes takes its
// membership with it, so the publication is written again after the table is created; a column that
// a column list or a row filter uses cannot be dropped or retyped while it is listed, so the member
// is dropped first and written again with the final column. None of these objects holds local data.

import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  DatabasePublication,
  DatabasePublicationMember,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { compareCodePoints, taggedNodes } from "@uncutsql/core/utils";

import type { PublicationObject } from "../codecs/publication.ts";
import { parentKey, parentsOf } from "../model/inheritance.ts";
import {
  memberObject,
  publicationParameters,
  publicationState,
  publicationStatements,
  schemaObject,
} from "../model/publications.ts";
import type { PublicationMember, PublicationState } from "../model/publications.ts";
import type { MigrationOperation } from "./plan.ts";

/** What the migration does to the tables and columns the publications name. */
export interface PublicationInputs {
  readonly after: readonly DatabasePublication[];
  readonly afterMembers: readonly DatabasePublicationMember[];
  readonly afterTables: readonly DatabaseTable[];
  readonly before: readonly DatabasePublication[];
  readonly beforeMembers: readonly DatabasePublicationMember[];
  readonly beforeTables: readonly DatabaseTable[];
  /** Before table key → before name → after name, of the columns that are renamed. */
  readonly columnRenames: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Before table key → before names of the columns the migration drops. */
  readonly columnsRemoved: ReadonlyMap<string, ReadonlySet<string>>;
  /** Before keys of the tables the migration drops (a table created again is one of them). */
  readonly droppedTables: ReadonlySet<string>;
  /** Table key → names of the columns the migration drops and adds again or retypes (either model). */
  readonly rewrittenColumns: ReadonlyMap<string, ReadonlySet<string>>;
  /** Before key of a table → its identity once renamed. */
  readonly tableRenames: ReadonlyMap<string, TableIdentity>;
}

/** The operations of the publications. */
export interface PublicationOperations {
  /** Members that must leave a kept publication before a table or a column goes or changes. */
  readonly detaches: readonly MigrationOperation[];
  /** `DROP PUBLICATION` of what is removed or recreated, before the tables. */
  readonly drops: readonly MigrationOperation[];
  /** Creates and changes, after the tables and columns are final. */
  readonly writes: readonly MigrationOperation[];
}

const keyOf = (identity: TableIdentity): string => tableKey(identity);

const sameList = (
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean =>
  left === undefined || right === undefined
    ? left === right
    : left.length === right.length &&
      left
        .toSorted(compareCodePoints)
        .every((name, at) => name === right.toSorted(compareCodePoints)[at]);

const sameMember = (left: PublicationMember, right: PublicationMember): boolean =>
  sameList(left.columns, right.columns) &&
  (left.where === undefined || right.where === undefined
    ? left.where === right.where
    : schemaValueEqual(left.where, right.where));

/** The names of the columns a row filter reads. */
const filterColumns = (where: SchemaValue | undefined): readonly string[] =>
  where === undefined
    ? []
    : (taggedNodes(where, "ColumnReference") as readonly { readonly column: string }[]).map(
        (reference) => reference.column,
      );

/** `where` with its column names and table qualifier renamed. */
const renameFilter = (
  where: SchemaValue,
  columns: ReadonlyMap<string, string> | undefined,
  table: { readonly from: string; readonly to: string } | undefined,
): SchemaValue => {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (typeof node !== "object" || node === null) {
      return node;
    }
    const record = node as Record<string, unknown>;
    const entries = Object.entries(record).map(([key, value]) => [key, walk(value)] as const);
    const walked = Object.fromEntries(entries);
    if (record["_tag"] !== "ColumnReference") {
      return walked;
    }
    const column = record["column"];
    const qualifier = record["table"];
    return {
      ...walked,
      ...(typeof column === "string" && columns?.has(column)
        ? { column: columns.get(column) }
        : {}),
      ...(table !== undefined && qualifier === table.from ? { table: table.to } : {}),
    };
  };
  return walk(where) as SchemaValue;
};

const descendantsOf = (
  tables: readonly DatabaseTable[],
): ((identity: TableIdentity) => boolean) => {
  const parents = new Set(tables.flatMap((table) => parentsOf(table).map(parentKey)));
  return (identity) => parents.has(keyOf(identity));
};

const tableObject = (identity: TableIdentity, only: boolean): PublicationObject =>
  memberObject({ identity }, only);

const alter = (
  name: string,
  action: "ADD" | "DROP",
  objects: readonly PublicationObject[],
): readonly MigrationOperation[] =>
  objects.length === 0
    ? []
    : [
        {
          _tag: "AlterPublication",
          statement: { _tag: "AlterPublicationObjects", action, name, objects },
        },
      ];

/** The operations of the publications of the migration. */
export const publicationOperations = (input: PublicationInputs): PublicationOperations => {
  const old = new Map(input.before.map((item) => [item.name, item]));
  const next = new Map(input.after.map((item) => [item.name, item]));
  const beforeOnly = descendantsOf(input.beforeTables);
  const afterOnly = descendantsOf(input.afterTables);
  const detaches: MigrationOperation[] = [];
  const drops: MigrationOperation[] = [];
  const writes: MigrationOperation[] = [];

  /** Whether the migration drops or retypes the column `name` of the before table `key`. */
  const columnGoes = (key: string, name: string): boolean => {
    const renamed = input.tableRenames.get(key);
    const afterName = input.columnRenames.get(key)?.get(name) ?? name;
    return (
      input.columnsRemoved.get(key)?.has(name) === true ||
      input.rewrittenColumns.get(key)?.has(name) === true ||
      (renamed !== undefined &&
        input.rewrittenColumns.get(keyOf(renamed))?.has(afterName) === true) ||
      input.rewrittenColumns.get(key)?.has(afterName) === true
    );
  };

  /**
   * What the engine still holds of the members `was` after the tables and columns of the migration
   * have changed, and the members to drop and to add to reach `now`.
   */
  const memberChanges = (
    was: readonly PublicationMember[],
    now: readonly PublicationMember[],
  ): {
    readonly added: readonly PublicationMember[];
    readonly detached: readonly PublicationObject[];
    readonly removed: readonly PublicationMember[];
  } => {
    const detached: PublicationObject[] = [];
    const held: PublicationMember[] = [];
    for (const member of was) {
      const key = keyOf(member.identity);
      if (input.droppedTables.has(key)) {
        continue;
      }
      const used = [...(member.columns ?? []), ...filterColumns(member.where)];
      if (used.some((column) => columnGoes(key, column))) {
        detached.push(tableObject(member.identity, beforeOnly(member.identity)));
        continue;
      }
      const renamed = input.tableRenames.get(key);
      const columns = input.columnRenames.get(key);
      held.push({
        ...(member.columns === undefined
          ? {}
          : { columns: member.columns.map((column) => columns?.get(column) ?? column) }),
        identity: renamed ?? member.identity,
        ...(member.where === undefined
          ? {}
          : {
              where: renameFilter(
                member.where,
                columns,
                renamed === undefined
                  ? undefined
                  : { from: member.identity.name, to: renamed.name },
              ),
            }),
      });
    }
    const keptMembers = new Map(held.map((member) => [keyOf(member.identity), member]));
    const wanted = new Map(now.map((member) => [keyOf(member.identity), member]));
    return {
      added: now.filter((member) => {
        const present = keptMembers.get(keyOf(member.identity));
        return present === undefined || !sameMember(present, member);
      }),
      detached,
      removed: held.filter((member) => {
        const target = wanted.get(keyOf(member.identity));
        return target === undefined || !sameMember(member, target);
      }),
    };
  };

  const created = (item: DatabasePublication): readonly MigrationOperation[] => {
    const written = publicationStatements([item], afterOnly);
    if ("error" in written) {
      return [];
    }
    return written.statements.flatMap((statement): MigrationOperation[] =>
      statement._tag === "CreatePublication"
        ? [{ _tag: "CreatePublication", definition: statement }]
        : statement._tag === "AlterPublicationOwner"
          ? [{ _tag: "AlterPublication", statement }]
          : [],
    );
  };

  for (const [name, was] of old) {
    const now = next.get(name);
    const wasState = publicationState(was.definition);
    const nowState = now === undefined ? undefined : publicationState(now.definition);
    if (now === undefined || wasState === undefined || nowState === undefined) {
      drops.push({ _tag: "DropPublication", name });
      continue;
    }
    if (wasState.allTables !== nowState.allTables) {
      drops.push({ _tag: "DropPublication", name });
      writes.push(...created(now));
      continue;
    }
    const { added, detached, removed } = memberChanges(wasState.members, nowState.members);
    detaches.push(...alter(name, "DROP", detached));
    const removedSchemas = wasState.schemas.filter((schema) => !nowState.schemas.includes(schema));
    const addedSchemas = nowState.schemas.filter((schema) => !wasState.schemas.includes(schema));
    const changes = [
      ...alter(name, "DROP", [
        ...removed.map((member) => tableObject(member.identity, afterOnly(member.identity))),
        ...removedSchemas.map(schemaObject),
      ]),
      ...alter(name, "ADD", [
        ...added.map((member) => memberObject(member, afterOnly(member.identity))),
        ...addedSchemas.map(schemaObject),
      ]),
    ];
    const parameters = parameterChanges(wasState, nowState);
    const settings: readonly MigrationOperation[] =
      parameters === undefined
        ? []
        : [
            {
              _tag: "AlterPublication",
              statement: { _tag: "AlterPublicationParameters", name, parameters },
            },
          ];
    // Turning `publish_via_partition_root` on comes first: it allows column lists and filters on a
    // partitioned table; turning it off comes after they are gone.
    writes.push(
      ...(nowState.viaRoot && !wasState.viaRoot
        ? [...settings, ...changes]
        : [...changes, ...settings]),
    );
    if (wasState.owner !== nowState.owner) {
      writes.push({
        _tag: "AlterPublication",
        statement: {
          _tag: "AlterPublicationOwner",
          name,
          role: nowState.owner ?? "CURRENT_USER",
        },
      });
    }
  }
  for (const [name, item] of next) {
    if (!old.has(name)) {
      writes.push(...created(item));
    }
  }
  // Members of external publications (Decision 17.3): only the members change, never the publication.
  const wasExternal = externalMembers(input.beforeMembers);
  const nowExternal = externalMembers(input.afterMembers);
  for (const name of [...new Set([...wasExternal.keys(), ...nowExternal.keys()])].toSorted(
    compareCodePoints,
  )) {
    const { added, detached, removed } = memberChanges(
      wasExternal.get(name) ?? [],
      nowExternal.get(name) ?? [],
    );
    detaches.push(...alter(name, "DROP", detached));
    writes.push(
      ...alter(
        name,
        "DROP",
        removed.map((member) => tableObject(member.identity, afterOnly(member.identity))),
      ),
      ...alter(
        name,
        "ADD",
        added.map((member) => memberObject(member, afterOnly(member.identity))),
      ),
    );
  }
  return { detaches, drops, writes };
};

/** The members of external publications, by publication name. */
const externalMembers = (
  members: readonly DatabasePublicationMember[],
): ReadonlyMap<string, readonly PublicationMember[]> => {
  const byName = new Map<string, PublicationMember[]>();
  for (const item of members) {
    const columns = item.definition["postgresql:columns"];
    const where = item.definition["postgresql:where"];
    const held = byName.get(item.publication) ?? [];
    held.push({
      ...(Array.isArray(columns) ? { columns: columns as readonly string[] } : {}),
      identity: item.table,
      ...(where === undefined ? {} : { where }),
    });
    byName.set(item.publication, held);
  }
  return byName;
};

/** `SET (…)` for what differs between `before` and `after`, or `undefined` when nothing does. */
const parameterChanges = (
  before: PublicationState,
  after: PublicationState,
): ReturnType<typeof publicationParameters> | undefined => {
  const all = publicationParameters(after, true);
  const parameters = {
    ...(before.generatedColumns === after.generatedColumns
      ? {}
      : { generatedColumns: all.generatedColumns }),
    ...(sameList(before.publish, after.publish) ? {} : { publish: all.publish }),
    ...(before.viaRoot === after.viaRoot ? {} : { viaRoot: all.viaRoot }),
  };
  return Object.keys(parameters).length === 0 ? undefined : parameters;
};
