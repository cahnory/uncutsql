import { EncodeError } from "@uncutsql/codec";
// The access lists of a model (ADR 0074 Decision 5, planner decisions F1 and F11): the folding of
// the lists of a replay into `privileges`, and the statements that turn one list into another.
import { functionKey, privilegesKey, tableKey } from "@uncutsql/core";
import type {
  CommentTarget,
  DatabaseDefaultPrivileges,
  DatabasePrivileges,
  DatabaseSchema,
  SchemaValue,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import type {
  AlterDefaultPrivileges,
  DefaultPrivilegesAction,
} from "../codecs/default-privileges.ts";
import type {
  GrantPrivileges,
  PrivilegeRoutine,
  PrivilegeTarget,
  RevokePrivileges,
} from "../codecs/grant.ts";
import type { TypeName } from "../codecs/type-name.ts";
import { identitySequenceOf } from "../migration/names.ts";
import { inPrivilegeOrder } from "./access-lists.ts";
import type { AccessItem, AccessKind } from "./access-lists.ts";
import { builtinInitialAccess } from "./builtin-catalog.ts";
import {
  absentDefaultPrivileges,
  defaultPrivilegeObjects,
  orderDefaultPrivileges,
} from "./default-privilege-entries.ts";
import { extensionFunctions, extensionRelation, extensionType } from "./extensions/catalog.ts";
import { extensionSchema } from "./extensions/declarations.ts";
import { typeSyntax } from "./functions.ts";
import { defaultNamespace } from "./identity.ts";
import { readPrivilegeSlot } from "./label-slots.ts";
import { languageSource } from "./languages.ts";
import {
  accessOf,
  builtinRoutineAccess,
  builtinRoutines,
  columnAccess,
  namespaceAccess,
  objectOwner,
  providedAccess,
  sequenceOwner,
  signatureLabel,
} from "./object-access.ts";
import type { Access } from "./object-access.ts";
import { slotTargets } from "./slot-targets.ts";

/** The lists in the order of the model: by `privilegesKey`. */
export const orderPrivileges = (
  lists: readonly DatabasePrivileges[],
): readonly DatabasePrivileges[] =>
  lists.toSorted((left, right) =>
    compareCodePoints(privilegesKey(left.target), privilegesKey(right.target)),
  );

/**
 * `database` with the lists of `comments` (its privilege slots) set in `privileges`. A list of an
 * object that the model no longer holds folds to none; a model without lists gets no key.
 */
export const foldPrivileges = (
  database: DatabaseSchema,
  comments: ReadonlyMap<string, string>,
): DatabaseSchema => {
  const entries = [...comments].flatMap(([key, text]) => {
    const slot = readPrivilegeSlot(key);
    return slot === undefined ? [] : [{ slot, text }];
  });
  if (!entries.length) {
    return database;
  }
  const targetOf = slotTargets(database);
  const lists = entries.flatMap(({ slot, text }): readonly DatabasePrivileges[] => {
    const target = targetOf(slot);
    return target === undefined ? [] : [{ items: JSON.parse(text) as AccessItem[], target }];
  });
  return lists.length ? { ...database, privileges: orderPrivileges(lists) } : database;
};

type Written = { readonly name: string; readonly schema?: string };

/** An object as the statements on its list name it. */
interface Subject {
  readonly access: Access;
  /** The column of a column list. */
  readonly column?: string;
  readonly kind: AccessKind;
  readonly target: PrivilegeTarget;
}

/** What the writing of a list reads of the model about the object `target` names. */
const subjectOf = (model: DatabaseSchema, target: CommentTarget): EncodeError | Subject => {
  const find = <T extends { readonly identity: { readonly name: string } }>(
    items: readonly T[] | undefined,
    identity: Written,
  ) =>
    (items ?? []).find((item) => tableKey(item.identity as never) === tableKey(identity as never));
  const named = ({ name, schema }: Written): Written => ({
    name,
    ...(schema === undefined ? {} : { schema }),
  });
  /** The extension of the model that has `name` in `schema`. */
  const declares = (extension: string, schema: string | undefined) =>
    (model.extensions ?? []).some(
      (item) => item.name === extension && extensionSchema(item) === (schema ?? defaultNamespace),
    );
  const relationAccess = (kind: "SEQUENCE" | "TABLE", identity: Written): Access => {
    const item =
      find(model.tables, identity) ??
      find(model.views, identity) ??
      find(model.sequences, identity) ??
      identityTable(identity);
    if (item !== undefined) {
      const sequence = find(model.sequences, identity);
      return accessOf(
        kind,
        item === sequence
          ? sequenceOwner(sequence, (table) => find(model.tables, table))
          : objectOwner(item),
      );
    }
    const provided = extensionRelation(identity.name);
    return provided !== undefined && declares(provided.extension.name, identity.schema)
      ? providedAccess(provided.extension.name, kind, identity.name)
      : accessOf(kind, "CURRENT_USER");
  };
  const identityTable = (identity: Written) => {
    const found = identitySequenceOf(model.tables, tableKey(identity as never));
    return found === undefined ? undefined : find(model.tables, found.table);
  };
  const relationTarget = (identity: Written): PrivilegeTarget => ({
    kind: "TABLE",
    objects: [named(identity)],
    tableKeyword: true,
  });
  const column = (identity: Written, name: string): Subject => ({
    access: columnAccess(relationAccess("TABLE", identity).owner),
    column: name,
    kind: "COLUMN",
    target: relationTarget(identity),
  });
  switch (target.kind) {
    case "table":
    case "view":
      return {
        access: relationAccess("TABLE", target.identity),
        kind: "TABLE",
        target: relationTarget(target.identity),
      };
    case "column":
      return column(target.table, target.column);
    case "viewColumn":
      return column(target.view, target.column);
    case "sequence":
      return {
        access: relationAccess("SEQUENCE", target.identity),
        kind: "SEQUENCE",
        target: { kind: "SEQUENCE", objects: [named(target.identity)] },
      };
    case "enum":
    case "type":
    case "domain": {
      const { identity } = target;
      const item =
        find(model.enums, identity) ??
        find(model.types, identity) ??
        find(model.domains, identity) ??
        find(model.tables, identity) ??
        find(model.views, identity);
      const provided = extensionType(identity.name);
      const access =
        item !== undefined
          ? accessOf("TYPE", objectOwner(item))
          : identity.schema === "pg_catalog"
            ? accessOf("TYPE", "CURRENT_USER", builtinInitialAccess("TYPE", identity.name))
            : provided !== undefined && declares(provided.extension.name, identity.schema)
              ? providedAccess(provided.extension.name, "TYPE", identity.name)
              : accessOf("TYPE", "CURRENT_USER");
      return {
        access,
        kind: "TYPE",
        target: { kind: target.kind === "domain" ? "DOMAIN" : "TYPE", objects: [named(identity)] },
      };
    }
    case "function": {
      const { identity, signature } = target;
      const fn = (model.functions ?? []).find(
        (item) => functionKey(item) === functionKey({ identity, signature }),
      );
      const routine: PrivilegeRoutine = {
        arguments: signature.map((value) => ({ type: typeSyntax(value) as TypeName })),
        ...named(identity),
      };
      const inputs = signature.map((value) => signatureLabel(value as SchemaValue)).join(",");
      const provided = extensionFunctions(identity.name).find(
        ({ extension, value }) =>
          value.arguments.join(",") === inputs && declares(extension.name, identity.schema),
      );
      const builtin =
        identity.schema === "pg_catalog"
          ? builtinRoutines(identity.name, signature as readonly SchemaValue[])[0]
          : undefined;
      return {
        access:
          fn !== undefined
            ? accessOf("FUNCTION", objectOwner(fn))
            : builtin !== undefined
              ? builtinRoutineAccess(builtin)
              : provided !== undefined
                ? providedAccess(
                    provided.extension.name,
                    "FUNCTION",
                    identity.name,
                    provided.value.arguments,
                  )
                : accessOf("FUNCTION", "CURRENT_USER"),
        kind: "FUNCTION",
        // A routine the model does not hold is written as `ROUTINE`, which names every kind.
        target: {
          kind:
            fn === undefined
              ? "ROUTINE"
              : fn.definition["kind"] === "procedure"
                ? "PROCEDURE"
                : "FUNCTION",
          routines: [routine],
        },
      };
    }
    case "language": {
      const declared = (model.languages ?? []).find((item) => item.name === target.name);
      const source = languageSource(target.name, {
        extensions: model.extensions ?? [],
        languages: new Map((model.languages ?? []).map((item) => [item.name, item])),
      });
      return {
        access:
          declared !== undefined
            ? accessOf("LANGUAGE", objectOwner(declared))
            : source?.kind === "extension" &&
                (model.extensions ?? []).some((item) => item.name === source.extension)
              ? providedAccess(source.extension, "LANGUAGE", target.name)
              : accessOf("LANGUAGE", "CURRENT_USER", builtinInitialAccess("LANGUAGE", target.name)),
        kind: "LANGUAGE",
        target: { kind: "LANGUAGE", names: [target.name] },
      };
    }
    case "foreignDataWrapper":
    case "server": {
      const kind = target.kind === "server" ? "FOREIGN SERVER" : "FOREIGN DATA WRAPPER";
      const item = (model.foreignData ?? []).find(
        (one) => one.kind === target.kind && "name" in one && one.name === target.name,
      );
      return {
        access: accessOf(kind, objectOwner(item)),
        kind,
        target: { kind, names: [target.name] },
      };
    }
    case "namespace": {
      const { name } = target.identity;
      return {
        access: namespaceAccess(
          name,
          (model.namespaces ?? []).find((item) => item.name === name),
        ),
        kind: "SCHEMA",
        target: { kind: "SCHEMA", names: [name] },
      };
    }
    default:
      return new EncodeError({ message: `PostgreSQL has no privileges on a ${target.kind}` });
  }
};

/**
 * What turns the list `before` of objects of `kind` into `after` (F11): revokes, option
 * revokes, grants and grants with option, one per grantee, privileges in PostgreSQL's order.
 */
const listActions = (
  { column, kind }: Pick<Subject, "column" | "kind">,
  before: readonly AccessItem[],
  after: readonly AccessItem[],
): readonly DefaultPrivilegesAction[] => {
  const key = (item: AccessItem) => JSON.stringify([item.grantee, item.privilege]);
  const old = new Map(before.map((item) => [key(item), item]));
  const wanted = new Map(after.map((item) => [key(item), item]));
  const statements = (
    items: readonly AccessItem[],
    write: (
      grantee: GrantPrivileges["grantees"][number],
      privileges: GrantPrivileges["privileges"],
    ) => DefaultPrivilegesAction,
  ) =>
    [...new Set(items.map((item) => item.grantee))].sort(compareCodePoints).map((grantee) =>
      write(
        grantee === "public" ? { _tag: "Public" } : { _tag: "Role", role: grantee },
        inPrivilegeOrder(
          kind,
          new Set(items.filter((item) => item.grantee === grantee).map((item) => item.privilege)),
        ).map((name) => ({ name, ...(column === undefined ? {} : { columns: [column] }) })),
      ),
    );
  const grant =
    (grantOption: boolean) =>
    (
      grantee: GrantPrivileges["grantees"][number],
      privileges: GrantPrivileges["privileges"],
    ): DefaultPrivilegesAction => ({
      _tag: "GrantPrivileges",
      grantees: [grantee],
      ...(grantOption ? { grantOption: true } : {}),
      privileges,
    });
  const revoke =
    (grantOptionFor: boolean) =>
    (
      grantee: GrantPrivileges["grantees"][number],
      privileges: GrantPrivileges["privileges"],
    ): DefaultPrivilegesAction => ({
      _tag: "RevokePrivileges",
      grantees: [grantee],
      ...(grantOptionFor ? { grantOptionFor: true } : {}),
      privileges,
    });
  return [
    ...statements(
      before.filter((item) => !wanted.has(key(item))),
      revoke(false),
    ),
    ...statements(
      before.filter((item) => item.grantable && wanted.get(key(item))?.grantable === false),
      revoke(true),
    ),
    ...statements(
      after.filter((item) => !item.grantable && !old.has(key(item))),
      grant(false),
    ),
    ...statements(
      after.filter((item) => item.grantable && old.get(key(item))?.grantable !== true),
      grant(true),
    ),
  ];
};

/** The owner of the object `target` names, as access items name it. */
export const accessOwner = (model: DatabaseSchema, target: CommentTarget): EncodeError | string => {
  const subject = subjectOf(model, target);
  return subject instanceof EncodeError ? subject : subject.access.owner;
};

/**
 * The statements that give `target`, whose list is `before`, the list `after`; an absent list is
 * the default. A list with a grantor other than the owner cannot be written: a migration grants as
 * the owner.
 */
export const accessStatements = (
  model: DatabaseSchema,
  target: CommentTarget,
  before: readonly AccessItem[] | undefined,
  after: readonly AccessItem[] | undefined,
): readonly (GrantPrivileges | RevokePrivileges)[] | EncodeError => {
  const subject = subjectOf(model, target);
  if (subject instanceof EncodeError) {
    return subject;
  }
  const { fallback, owner } = subject.access;
  const items = after ?? fallback;
  if (items.some((item) => item.grantor !== owner)) {
    return new EncodeError({
      message: `The privileges of ${privilegesKey(target)} have a grantor other than its owner, which a migration cannot write`,
    });
  }
  return listActions(subject, before ?? fallback, items).map((action) => ({
    ...action,
    target: subject.target,
  }));
};

/**
 * The statements of a model's lists, from the defaults. Column lists follow the others: a `REVOKE`
 * on a relation also revokes on its columns.
 */
export const privilegeStatements = (
  model: DatabaseSchema,
): readonly (GrantPrivileges | RevokePrivileges)[] | EncodeError => {
  const column = ({ target }: DatabasePrivileges) =>
    Number(target.kind === "column" || target.kind === "viewColumn");
  const written: (GrantPrivileges | RevokePrivileges)[] = [];
  for (const list of orderPrivileges(model.privileges ?? []).toSorted(
    (left, right) => column(left) - column(right),
  )) {
    const statements = accessStatements(model, list.target, undefined, list.items);
    if (statements instanceof EncodeError) {
      return statements;
    }
    written.push(...statements);
  }
  return written;
};

/**
 * The statements that turn one default privileges entry, whose items are `before`, into `after`;
 * absent items are what no entry stands for. `FOR ROLE` is written for a named role only.
 */
export const defaultPrivilegeEntryStatements = (
  entry: Pick<DatabaseDefaultPrivileges, "objects" | "role" | "schema">,
  before: readonly AccessItem[] | undefined,
  after: readonly AccessItem[] | undefined,
): readonly AlterDefaultPrivileges[] | EncodeError => {
  const { objects, role, schema } = entry;
  const absent = absentDefaultPrivileges(entry);
  const items = after ?? absent;
  if (items.some((item) => item.grantor !== role)) {
    return new EncodeError({
      message: `The default privileges of role ${role} have a grantor other than the role, which a migration cannot write`,
    });
  }
  const { kind, target } = defaultPrivilegeObjects[objects];
  const clauses: AlterDefaultPrivileges["clauses"] = [
    ...(role === "CURRENT_USER" ? [] : [{ _tag: "ForRoles" as const, roles: [role] }]),
    ...(schema === undefined ? [] : [{ _tag: "InSchemas" as const, schemas: [schema] }]),
  ];
  return listActions({ kind }, before ?? absent, items).map((action) => ({
    _tag: "AlterDefaultPrivileges" as const,
    action,
    clauses,
    objects: target,
  }));
};

/** The statements of a model's default privileges entries, from the defaults. */
export const defaultPrivilegeStatements = (
  model: DatabaseSchema,
): readonly AlterDefaultPrivileges[] | EncodeError => {
  const written: AlterDefaultPrivileges[] = [];
  for (const entry of orderDefaultPrivileges(model.defaultPrivileges ?? [])) {
    const statements = defaultPrivilegeEntryStatements(entry, undefined, entry.items);
    if (statements instanceof EncodeError) {
      return statements;
    }
    written.push(...statements);
  }
  return written;
};
