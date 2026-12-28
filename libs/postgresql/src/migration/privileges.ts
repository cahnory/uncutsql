// Default privileges and access lists of a migration (ADR 0074 Decision 6.4, planner decision G7,
// and Decision 5.6). The changed default privileges entries are written before every creation.
//
// Phase 12e of ADR 0074 Decision 5.6 (planner decision F11), after the security labels of phase 12d:
// the `GRANT` and `REVOKE` statements of a migration. For each access list of either model, the
// statements turn the list that the migration leaves into the wanted one:
// - a kept object has its before list, under its after name, moved by a change of its owner;
// - an object that the plan creates, or drops and creates again, has the list that the after default
//   privileges entries of the role owning it at its creation give it, moved to its after owner, or
//   the default of its after owner;
// - an object that the plan drops, or whose extension it drops, gets nothing.
// The statements on an identity sequence that the tail re-creation (ADR 0047) creates run with the
// tail, once the sequence exists.
import { EncodeError } from "@uncutsql/codec";
import { defaultPrivilegesKey, functionKey, privilegesKey, tableKey } from "@uncutsql/core";
import type {
  CommentTarget,
  DatabaseSchema,
  MigrationProcedure,
  TableIdentity,
} from "@uncutsql/core";

import type { AlterDefaultPrivileges } from "../codecs/default-privileges.ts";
import type { GrantPrivileges, RevokePrivileges } from "../codecs/grant.ts";
import type { AccessItem, AccessKind } from "../model/access-lists.ts";
import { replaceAccessRole } from "../model/access-lists.ts";
import { orderDefaultPrivileges } from "../model/default-privilege-entries.ts";
import { creationAccess } from "../model/default-privileges.ts";
import type { EnumRenameMaps } from "../model/enum-renames.ts";
import { extensionByName, extensionRelation } from "../model/extensions/catalog.ts";
import { extensionSchema } from "../model/extensions/declarations.ts";
import { defaultNamespace, predefinedNamespaces } from "../model/identity.ts";
import {
  accessOwner,
  accessStatements,
  defaultPrivilegeEntryStatements,
  orderPrivileges,
} from "../model/privilege-writing.ts";
import { applyRenames } from "./canonical.ts";
import { columnSlot, commentSlots } from "./comments.ts";
import type { CommentPhase } from "./comments.ts";
import { identitySequenceNameOf, identitySequenceOf, resolvedTableKey } from "./names.ts";
import { providedBy } from "./security-labels.ts";

export interface PrivilegePhase extends CommentPhase {
  readonly enumRenames: Required<EnumRenameMaps>;
  /** The procedures before inherited columns are taken out of them. */
  readonly logical: readonly MigrationProcedure[];
  /** The before model as the parent wrote it, a renamed schema apart. */
  readonly original: DatabaseSchema;
  /** `resolvedTableKey`s of the enum types that the plan drops and creates again. */
  readonly rebuiltEnums: ReadonlySet<string>;
  /** `resolvedTableKey`s of the identity sequences that the tail re-creation creates. */
  readonly tailSequences: ReadonlySet<string>;
}

type Statement = GrantPrivileges | RevokePrivileges;

/**
 * The statements that turn the before entries into the after ones: `global` for the entries without
 * schema, `local` for those of a schema, which run once the schema exists. An entry of a schema that
 * the plan drops goes with it.
 */
export const defaultPrivilegeOperations = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  procedures: readonly MigrationProcedure[],
):
  | EncodeError
  | {
      readonly global: readonly AlterDefaultPrivileges[];
      readonly local: readonly AlterDefaultPrivileges[];
    } => {
  const keyedEntries = ({ defaultPrivileges }: DatabaseSchema) =>
    new Map((defaultPrivileges ?? []).map((entry) => [defaultPrivilegesKey(entry), entry]));
  const old = keyedEntries(before);
  const wanted = keyedEntries(after);
  const droppedSchemas = new Set(
    procedures.flatMap((procedure) =>
      procedure._tag === "DropNamespace" ? [procedure.namespace.name] : [],
    ),
  );
  const global: AlterDefaultPrivileges[] = [];
  const local: AlterDefaultPrivileges[] = [];
  for (const entry of orderDefaultPrivileges([...new Map([...old, ...wanted]).values()])) {
    if (entry.schema !== undefined && droppedSchemas.has(entry.schema)) {
      continue;
    }
    const key = defaultPrivilegesKey(entry);
    const statements = defaultPrivilegeEntryStatements(
      entry,
      old.get(key)?.items,
      wanted.get(key)?.items,
    );
    if (statements instanceof EncodeError) {
      return statements;
    }
    (entry.schema === undefined ? global : local).push(...statements);
  }
  return { global, local };
};

/** An object that takes default privileges (planner decision G6). */
interface Creatable {
  readonly kind: AccessKind;
  readonly schema?: string;
  readonly target: CommentTarget;
}

/** The objects of `model` that take default privileges: no row type and no shell type. */
const creatableObjects = (model: DatabaseSchema): readonly Creatable[] => {
  const inSchema = <T extends { readonly identity: TableIdentity }>(
    kind: AccessKind,
    items: readonly T[] | undefined,
    target: (item: T) => CommentTarget,
  ): readonly Creatable[] =>
    (items ?? []).map((item) => ({
      kind,
      schema: item.identity.schema ?? defaultNamespace,
      target: target(item),
    }));
  return [
    ...inSchema("TABLE", model.tables, ({ identity }) => ({ identity, kind: "table" })),
    ...inSchema("TABLE", model.views, ({ identity }) => ({ identity, kind: "view" })),
    ...inSchema("SEQUENCE", model.sequences, ({ identity }) => ({ identity, kind: "sequence" })),
    ...inSchema("FUNCTION", model.functions, ({ identity, signature }) => ({
      identity,
      kind: "function",
      signature,
    })),
    ...inSchema("TYPE", model.enums, ({ identity }) => ({ identity, kind: "enum" })),
    ...inSchema("TYPE", model.domains, ({ identity }) => ({ identity, kind: "domain" })),
    ...inSchema(
      "TYPE",
      model.types?.filter(({ kind }) => kind !== "shell"),
      ({ identity }) => ({ identity, kind: "type" }),
    ),
    ...model.tables.flatMap((table) =>
      table.columns
        .filter((column) => column.constraints?.some((item) => item.kind === "Identity"))
        .flatMap((column) =>
          inSchema("SEQUENCE", [table], ({ identity }) => ({
            identity: { ...identity, name: identitySequenceNameOf(table, column.name) },
            kind: "sequence",
          })),
        ),
    ),
    ...(model.namespaces ?? []).map(({ identity }): Creatable => ({
      kind: "SCHEMA",
      target: { identity, kind: "namespace" },
    })),
  ];
};

const keyed = <T extends { readonly identity: TableIdentity }>(
  items: readonly T[] | undefined,
  identity: TableIdentity,
): T | undefined =>
  (items ?? []).find((item) => resolvedTableKey(item.identity) === resolvedTableKey(identity));

/** The relation a list is on or in, for the kinds that name one. */
const relationOf = (target: CommentTarget): TableIdentity | undefined => {
  switch (target.kind) {
    case "table":
    case "view":
    case "sequence":
      return target.identity;
    case "column":
      return target.table;
    case "viewColumn":
      return target.view;
    default:
      return undefined;
  }
};

/** The table column whose identity sequence `identity` names. */
const identityColumn = (model: DatabaseSchema, identity: TableIdentity) => {
  const found = identitySequenceOf(model.tables, resolvedTableKey(identity));
  const table = found === undefined ? undefined : keyed(model.tables, found.table);
  return table === undefined ? undefined : { column: found!.column, table };
};

/** Whether `model` declares the object of `target`. */
const declares = (model: DatabaseSchema, target: CommentTarget): boolean => {
  const relation = (identity: TableIdentity) =>
    keyed(model.tables, identity) !== undefined ||
    keyed(model.views, identity) !== undefined ||
    keyed(model.sequences, identity) !== undefined ||
    identityColumn(model, identity) !== undefined;
  switch (target.kind) {
    case "table":
    case "view":
    case "sequence":
      return relation(target.identity);
    case "column": {
      const table = keyed(model.tables, target.table);
      return table === undefined
        ? relation(target.table)
        : table.columns.some((column) => column.name === target.column);
    }
    case "viewColumn":
      return keyed(model.views, target.view) !== undefined;
    case "enum":
    case "type":
    case "domain":
      return [model.enums, model.types, model.domains, model.tables, model.views].some(
        (items) => keyed<{ identity: TableIdentity }>(items, target.identity) !== undefined,
      );
    case "function":
      return (model.functions ?? []).some((item) => functionKey(item) === functionKey(target));
    case "language":
      return (model.languages ?? []).some((item) => item.name === target.name);
    case "foreignDataWrapper":
    case "server":
      return (model.foreignData ?? []).some(
        (item) => item.kind === target.kind && "name" in item && item.name === target.name,
      );
    case "namespace":
      return (
        predefinedNamespaces.includes(target.identity.name) ||
        (model.namespaces ?? []).some((item) => item.name === target.identity.name)
      );
    default:
      return false;
  }
};

/** The extension of `models` that provides the object of `target`, when no model declares it. */
const providerOf = (
  target: CommentTarget,
  models: readonly DatabaseSchema[],
): string | undefined => {
  const installed = models.flatMap((model) => (model.extensions ?? []).map(({ name }) => name));
  const relation = relationOf(target);
  if (relation !== undefined) {
    const found = extensionRelation(relation.name)?.extension.name;
    return found !== undefined && installed.includes(found) ? found : undefined;
  }
  if (target.kind === "foreignDataWrapper") {
    return installed.find((name) =>
      extensionByName(name)?.foreignDataWrappers.some((item) => item.name === target.name),
    );
  }
  return providedBy(target, models);
};

/** The before lists whose object the plan drops: another object may take its name. */
const droppedKeys = (procedures: readonly MigrationProcedure[]): ReadonlySet<string> => {
  const keys = new Set<string>();
  const add = (kind: string, identity: TableIdentity, column?: string) =>
    keys.add(JSON.stringify([kind, resolvedTableKey(identity), column ?? null]));
  for (const procedure of procedures) {
    switch (procedure._tag) {
      case "DropTable":
        add("relation", procedure.table.identity);
        break;
      case "DropSequence":
        add("relation", procedure.sequence.identity);
        break;
      case "DropView":
        add("relation", procedure.view);
        break;
      case "DropEnum":
        add("type", procedure.enum.identity);
        break;
      case "DropType":
        add("type", procedure.type.identity);
        break;
      case "DropDomain":
        add("type", procedure.domain.identity);
        break;
      case "AlterTable":
      case "RenameTable":
        for (const change of procedure.changes) {
          if (change._tag === "ColumnRemoved") {
            add("relation", procedure.before.identity, change.column.name);
          }
        }
        break;
    }
  }
  return keys;
};

const isDropped = (dropped: ReadonlySet<string>, target: CommentTarget): boolean => {
  const relation = relationOf(target);
  const has = (kind: string, identity: TableIdentity, column?: string) =>
    dropped.has(JSON.stringify([kind, resolvedTableKey(identity), column ?? null]));
  if (relation !== undefined) {
    return (
      has("relation", relation) ||
      (target.kind === "column" && has("relation", relation, target.column))
    );
  }
  return (
    (target.kind === "enum" || target.kind === "type" || target.kind === "domain") &&
    (has("type", target.identity) || has("relation", target.identity))
  );
};

/** A before target as the after model names it. */
const retargeting = (phase: PrivilegePhase) => {
  const { after, enumRenames, logical, original } = phase;
  const tables = new Map<string, TableIdentity>();
  const columns = new Map<string, Map<string, string>>();
  const sequences = new Map<string, string>();
  const types = new Map<string, TableIdentity>();
  for (const procedure of logical) {
    switch (procedure._tag) {
      case "RenameTable":
      case "AlterTable": {
        const key = resolvedTableKey(procedure.before.identity);
        if (procedure._tag === "RenameTable") {
          tables.set(key, procedure.after.identity);
        }
        for (const change of procedure.changes) {
          if (change._tag === "ColumnRenamed") {
            const names = columns.get(key) ?? new Map<string, string>();
            columns.set(key, names.set(change.before.name, change.after.name));
          }
        }
        break;
      }
      case "RenameSequence":
        sequences.set(resolvedTableKey(procedure.before.identity), procedure.after.name);
        break;
      case "RenameEnum":
      case "RenameType":
      case "RenameDomain":
        types.set(resolvedTableKey(procedure.before.identity), procedure.after.identity);
        break;
    }
  }
  // Aligned with `original` by position, as `applyRenames` maps every list.
  const renamed = applyRenames(applyRenames(original, { ...enumRenames, tables: new Map() }), {
    columns,
    sequences,
    tables,
  });
  const moved = (identity: TableIdentity): TableIdentity => {
    const key = resolvedTableKey(identity);
    const sequence = (original.sequences ?? []).findIndex(
      (item) => resolvedTableKey(item.identity) === key,
    );
    if (sequence >= 0) {
      return renamed.sequences![sequence]!.identity;
    }
    const owned = identityColumn(original, identity);
    if (owned !== undefined) {
      // PostgreSQL keeps the name through a rename; the plan then writes the one of the after model.
      const table = renamed.tables[original.tables.indexOf(owned.table)]!;
      const at = owned.table.columns.findIndex((item) => item.name === owned.column);
      const next = keyed(after.tables, table.identity);
      return next === undefined
        ? identity
        : { ...table.identity, name: identitySequenceNameOf(next, table.columns[at]!.name) };
    }
    return tables.get(key) ?? identity;
  };
  /** `ALTER EXTENSION … SET SCHEMA` moves what the extension provides. */
  const relocated = (target: CommentTarget, identity: TableIdentity): TableIdentity => {
    const provider = declares(original, target) ? undefined : providerOf(target, [original]);
    const [was, will] = [original, after].map((model) => {
      const found = (model.extensions ?? []).find((item) => item.name === provider);
      return found === undefined ? undefined : extensionSchema(found);
    });
    return was !== undefined && will !== undefined && (identity.schema ?? defaultNamespace) === was
      ? { ...identity, schema: will }
      : identity;
  };
  const retarget = (target: CommentTarget): CommentTarget => {
    switch (target.kind) {
      case "table":
      case "sequence":
        return { ...target, identity: relocated(target, moved(target.identity)) };
      case "column": {
        const key = resolvedTableKey(target.table);
        return {
          ...target,
          column: columns.get(key)?.get(target.column) ?? target.column,
          table: relocated(target, moved(target.table)),
        };
      }
      case "enum":
      case "domain":
      case "type": {
        const key = resolvedTableKey(target.identity);
        return {
          ...target,
          identity: relocated(target, types.get(key) ?? tables.get(key) ?? target.identity),
        };
      }
      case "function": {
        const at = (original.functions ?? []).findIndex(
          (item) => functionKey(item) === functionKey(target),
        );
        const fn = at < 0 ? undefined : renamed.functions![at]!;
        return fn === undefined
          ? { ...target, identity: relocated(target, target.identity) }
          : { ...target, identity: fn.identity, signature: fn.signature };
      }
      default:
        return target;
    }
  };
  return { renamed, retarget };
};

/** Whether the plan creates the object of `target`, or creates it again. */
const creation = (phase: PrivilegePhase, renamed: DatabaseSchema) => {
  const { after, before, procedures, rebuiltEnums } = phase;
  const { created, slotOf } = commentSlots(phase);
  const renewed = new Set(
    procedures.flatMap((procedure) =>
      procedure._tag === "CreateExtension" ? [procedure.extension.name] : [],
    ),
  );
  const has = (target: CommentTarget) => {
    const slot = slotOf(target);
    return slot !== undefined && created.has(slot);
  };
  const tableColumn = (table: TableIdentity, column: string) =>
    has({ identity: table, kind: "table" }) || created.has(columnSlot(table, column));
  /** An identity sequence is created with its column, or with the identity of a kept one. */
  const identity = (sequence: TableIdentity): boolean | undefined => {
    const owned = identityColumn(after, sequence);
    if (owned === undefined) {
      return undefined;
    }
    const kept = keyed(renamed.tables, owned.table.identity)?.columns.find(
      (column) => column.name === owned.column,
    );
    return (
      tableColumn(owned.table.identity, owned.column) ||
      (kept !== undefined && !(kept.constraints ?? []).some((item) => item.kind === "Identity"))
    );
  };
  return (target: CommentTarget): boolean => {
    if (!declares(after, target)) {
      const provider = providerOf(target, [before, after]);
      return provider !== undefined && renewed.has(provider);
    }
    switch (target.kind) {
      case "sequence":
        return identity(target.identity) ?? has(target);
      case "column":
        return identity(target.table) ?? tableColumn(target.table, target.column);
      case "viewColumn":
        return has({ identity: target.view, kind: "view" });
      case "view":
        return has(target);
      case "enum":
      case "type":
      case "domain":
        return (
          rebuiltEnums.has(resolvedTableKey(target.identity)) ||
          (["enum", "type", "domain", "table", "view"] as const).some((kind) =>
            has({ identity: target.identity, kind }),
          )
        );
      case "namespace":
        return !predefinedNamespaces.includes(target.identity.name) && has(target);
      default:
        return has(target);
    }
  };
};

/** The list without what the revokes on its relation take from the column (planner decision F7). */
const withoutRevoked = (
  items: readonly AccessItem[],
  revokes: readonly RevokePrivileges[],
): readonly AccessItem[] =>
  items.flatMap((item) => {
    const taken = revokes.filter(
      ({ grantees, privileges }) =>
        grantees.some(
          (grantee) => (grantee._tag === "Public" ? "public" : grantee.role) === item.grantee,
        ) &&
        typeof privileges !== "string" &&
        !("columns" in privileges) &&
        privileges.some(({ name }) => name === item.privilege),
    );
    if (taken.some((statement) => statement.grantOptionFor !== true)) {
      return [];
    }
    return [taken.length ? { ...item, grantable: false } : item];
  });

const isRevoke = (statement: Statement): statement is RevokePrivileges =>
  statement._tag === "RevokePrivileges";

/**
 * The statements of each list, those of relations before those of their columns: `written` for
 * phase 12e, `tail` for those on the sequences of `tailSequences`.
 */
export const privilegeOperations = (
  phase: PrivilegePhase,
):
  | EncodeError
  | { readonly tail: readonly Statement[]; readonly written: readonly Statement[] } => {
  const { after, original, tailSequences } = phase;
  if (
    !(
      after.privileges?.length ||
      original.privileges?.length ||
      after.defaultPrivileges?.length ||
      original.defaultPrivileges?.length
    )
  ) {
    return { tail: [], written: [] };
  }
  const { renamed, retarget } = retargeting(phase);
  const dropped = droppedKeys(phase.logical);
  const droppedExtensions = new Set(
    phase.procedures.flatMap((procedure) =>
      procedure._tag === "DropExtension" ? [procedure.extension.name] : [],
    ),
  );
  const lists = new Map<
    string,
    {
      after?: readonly AccessItem[];
      before?: { readonly items: readonly AccessItem[]; readonly target: CommentTarget };
      target: CommentTarget;
    }
  >();
  for (const { items, target } of original.privileges ?? []) {
    if (!isDropped(dropped, target)) {
      const next = retarget(target);
      lists.set(privilegesKey(next), { before: { items, target }, target: next });
    }
  }
  for (const { items, target } of after.privileges ?? []) {
    const key = privilegesKey(target);
    lists.set(key, { ...lists.get(key), after: items, target });
  }
  const isCreated = creation(phase, renamed);
  // With entries, a new object may need statements although no model gives it a list.
  const entries = new Map(
    (after.defaultPrivileges ?? []).map((entry) => [defaultPrivilegesKey(entry), entry]),
  );
  const creatable = new Map(
    entries.size === 0
      ? []
      : creatableObjects(after).map((object) => [privilegesKey(object.target), object]),
  );
  for (const [key, { target }] of creatable) {
    if (!lists.has(key) && isCreated(target)) {
      lists.set(key, { target });
    }
  }
  const gone = (target: CommentTarget, before: CommentTarget | undefined): boolean => {
    if (declares(after, target)) {
      return false;
    }
    const provider = providerOf(target, [original, after]);
    return provider === undefined
      ? before !== undefined && declares(original, before)
      : droppedExtensions.has(provider);
  };
  const isColumn = ({ kind }: CommentTarget) => Number(kind === "column" || kind === "viewColumn");
  const ordered = orderPrivileges(
    [...lists.values()].map(({ target }) => ({ items: [], target })),
  ).toSorted((left, right) => isColumn(left.target) - isColumn(right.target));
  /**
   * The role that owns a created object at its creation: the migration role, except for the
   * identity sequence of a kept table, which the table's owner at that moment owns.
   */
  const creator = (target: CommentTarget): EncodeError | string => {
    const owned = target.kind === "sequence" ? identityColumn(after, target.identity) : undefined;
    const table: CommentTarget | undefined =
      owned === undefined ? undefined : { identity: owned.table.identity, kind: "table" };
    if (table === undefined || isCreated(table)) {
      return "CURRENT_USER";
    }
    // The tail adds its identities after the owner changes, the other phases before them.
    const late = tailSequences.has(resolvedTableKey(relationOf(target)!));
    return accessOwner(late ? after : renamed, table);
  };
  const revoked = new Map<string, RevokePrivileges[]>();
  const written: Statement[] = [];
  const tail: Statement[] = [];
  for (const { target } of ordered) {
    const list = lists.get(privilegesKey(target))!;
    if (gone(target, list.before?.target)) {
      continue;
    }
    let left: readonly AccessItem[] | undefined;
    const created = isCreated(target);
    const object = created ? creatable.get(privilegesKey(target)) : undefined;
    if (object !== undefined) {
      // The object is created with the entries of its creator, then the plan gives it to its owner.
      const from = creator(target);
      if (from instanceof EncodeError) {
        return from;
      }
      const given = creationAccess(entries, object.kind, from, object.schema);
      if (given !== undefined) {
        const to = accessOwner(after, target);
        if (to instanceof EncodeError) {
          return to;
        }
        left = replaceAccessRole(given, from, to);
      }
    } else if (list.before !== undefined && !created) {
      const from = accessOwner(original, list.before.target);
      if (from instanceof EncodeError) {
        return from;
      }
      const to = accessOwner(after, target);
      if (to instanceof EncodeError) {
        return to;
      }
      left = from === to ? list.before.items : replaceAccessRole(list.before.items, from, to);
    }
    const relation = relationOf(target);
    const key = relation === undefined ? undefined : tableKey(relation);
    if (left !== undefined && key !== undefined && isColumn(target)) {
      left = withoutRevoked(left, revoked.get(key) ?? []);
    }
    const statements = accessStatements(after, target, left, list.after);
    if (statements instanceof EncodeError) {
      return statements;
    }
    if (key !== undefined && !isColumn(target)) {
      revoked.set(key, statements.filter(isRevoke));
    }
    const late = relation !== undefined && tailSequences.has(resolvedTableKey(relation));
    (late ? tail : written).push(...statements);
  }
  return { tail, written };
};
