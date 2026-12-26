import { tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseTable,
  MissingObject,
  SchemaValue,
} from "@uncutsql/core";

import type { AlterTableAction } from "../codecs/alter-table.ts";
import type { ForeignKeyElement } from "../codecs/create-table/types.ts";
import { constraintNames } from "./constraint-names.ts";
import type { NamedConstraint } from "./constraint-names.ts";
import { keyPartColumns } from "./constraints.ts";
import {
  caseVariantExternal,
  checkExternalReference,
  externalReferencePartKey,
  forwardExternalDeclaration,
  nonAsciiAliasCandidate,
  nonAsciiAliasReason,
} from "./externals.ts";
import type { ReferenceContext } from "./externals.ts";
import { relationIdentity, relationLabel } from "./identity.ts";
import { checkIndexName, coveringTerms, covers, supportIndexes, surviving } from "./indexes.ts";
import type { LiveKey } from "./indexes.ts";
import { foldKey } from "./names.ts";
import type { ModelRules, UsableKeyPart } from "./profile.ts";
import type { Report } from "./tables.ts";

/*
 * The key and constraint parts of `ALTER TABLE` (ADR 0036 Decision 3), as MySQL 8.4 applies them.
 *
 * Drops and `RENAME INDEX` name what the table holds before the statement. The keys InnoDB
 * generated for foreign keys are indexes of the table: one that `supportIndexes` no longer gives
 * (its foreign key dropped, or renamed by the model) joins the model's indexes and stays marked as
 * generated (`LiveKey.modeled`), since a later key that covers it still replaces it. Renaming such
 * a key makes it an ordinary index.
 */

type Fail = (
  action: AlterTableAction,
  code: string,
  message: string,
  column?: string,
  missing?: MissingObject,
) => void;

const columnsOf = (item: Constraint, key: "columns" | "referencedColumns"): readonly string[] =>
  item.properties[key] as readonly string[];

const primaryParts = (table: DatabaseTable): readonly SchemaValue[] | undefined =>
  table.constraints.find((item) => item.kind === "PrimaryKey")?.properties["parts"] as
    | readonly SchemaValue[]
    | undefined;

const keyId = (name: string, columns: readonly string[]): string =>
  JSON.stringify([foldKey(name), columns]);

const supportIds = (table: DatabaseTable, usable: UsableKeyPart): ReadonlySet<string> =>
  new Set(
    supportIndexes(table, usable).map((item) => keyId(item.name, keyPartColumns(item.terms))),
  );

/** The index a generated key is. */
const generatedIndex = (name: string, columns: readonly string[]): DatabaseIndex => ({
  key: foldKey(name),
  name,
  terms: columns.map((column) => ({ column })),
  unique: false,
  where: null,
});

const withIndexes = (table: DatabaseTable, indexes: readonly DatabaseIndex[]): DatabaseTable => {
  const { indexes: _, ...rest } = table;
  return indexes.length ? { ...rest, indexes } : rest;
};

/**
 * Moves into the model's indexes the generated keys that `supportIndexes` gave for `before` and
 * no longer gives for `after`.
 */
export const adoptKeys = (
  before: DatabaseTable,
  after: DatabaseTable,
  live: readonly LiveKey[],
  usable: UsableKeyPart,
): { readonly live: readonly LiveKey[]; readonly table: DatabaseTable } => {
  const given = supportIds(before, usable);
  let table = after;
  const keys = [...live];
  // An adopted key takes its name, which may change the names of the others.
  for (let changed = true; changed;) {
    changed = false;
    const expected = supportIds(table, usable);
    const at = keys.findIndex(
      (key) =>
        !key.modeled &&
        given.has(keyId(key.name, key.columns)) &&
        !expected.has(keyId(key.name, key.columns)),
    );
    if (at >= 0) {
      const key = keys[at]!;
      keys[at] = { ...key, modeled: true };
      table = withIndexes(table, [...(table.indexes ?? []), generatedIndex(key.name, key.columns)]);
      changed = true;
    }
  }
  return { live: keys, table };
};

export interface DroppedKeys {
  readonly live: readonly LiveKey[];
  /** The `CHECK` and foreign-key names of the table before the statement. */
  readonly names: readonly NamedConstraint[];
  /** The constraints the statement drops. */
  readonly removed: ReadonlySet<Constraint>;
  /** The table without what the statement drops, with its indexes renamed. */
  readonly table: DatabaseTable;
}

/** Applies the drops and `RENAME INDEX` actions of a statement. */
export const dropKeys = (
  table: DatabaseTable,
  live: readonly LiveKey[],
  actions: readonly AlterTableAction[],
  refuse: Fail,
  rules: ModelRules,
): DroppedKeys => {
  const label = relationLabel(table.identity);
  const names = constraintNames(table, rules.derivedNames);
  const removed = new Set<Constraint>();
  // The indexes of the table, generated keys included, by folded name.
  const indexes = new Set([
    ...(table.indexes ?? []).map((index) => index.key),
    ...live.map((key) => foldKey(key.name)),
  ]);
  const dropped = new Set<string>();
  const renamed = new Map<string, { readonly action: AlterTableAction; readonly name: string }>();
  const primary = table.constraints.find((item) => item.kind === "PrimaryKey");
  const dropPrimary = (action: AlterTableAction) => {
    if (primary === undefined || removed.has(primary)) {
      // `DROP PRIMARY KEY` names no constraint, so the diagnostic carries no name identity and a
      // retarget refuses rather than guessing one from the owner table.
      refuse(action, "UndeclaredConstraint", `${label} has no primary key`);
    } else {
      removed.add(primary);
    }
  };
  const index = (action: AlterTableAction, name: string): string | undefined => {
    const key = foldKey(name);
    if (!indexes.has(key) || dropped.has(key) || renamed.has(key)) {
      // The folded name travels in `missing` so a retarget compares identity and refuses a
      // statement that names a different index, instead of rewriting whatever name it holds.
      refuse(action, "UndeclaredIndex", `${name} is not an index of ${label}`, undefined, {
        index: key,
        table: table.identity,
      });
      return undefined;
    }
    return key;
  };
  const named = (kind: NamedConstraint["kind"], name: string): NamedConstraint | undefined =>
    names.find((item) => item.kind === kind && foldKey(item.name) === foldKey(name));
  const dropNamed = (action: AlterTableAction, kind: NamedConstraint["kind"], name: string) => {
    const found = named(kind, name);
    const what = kind === "Check" ? "CHECK" : "foreign key";
    if (found === undefined || removed.has(found.constraint)) {
      // The folded name and the kind travel in `missing` so a retarget compares the full
      // identity: a missing foreign key never retargets a DROP CHECK of the same name, and the
      // inverse, instead of rewriting whatever constraint the statement holds.
      refuse(action, "UndeclaredConstraint", `${name} is not a ${what} of ${label}`, undefined, {
        constraint: foldKey(name),
        constraintKind: kind === "Check" ? "check" : "foreignKey",
        table: table.identity,
      });
    } else if (found.column !== undefined && rules.columnChecks === "attribute") {
      // The constraint exists and is only undroppable this way: no name is missing, so the
      // diagnostic carries none and a retarget refuses rather than renaming a present constraint.
      refuse(
        action,
        "UndeclaredConstraint",
        `${name} is the CHECK of a column of ${label}, which only redefining the column removes`,
      );
    } else {
      removed.add(found.constraint);
    }
  };
  for (const action of actions) {
    switch (action._tag) {
      case "DropPrimaryKey":
        dropPrimary(action);
        break;
      case "DropCheck":
        dropNamed(action, "Check", action.name);
        break;
      case "DropForeignKey":
        dropNamed(action, "ForeignKey", action.name);
        break;
      case "DropConstraint": {
        const other =
          named("Check", action.name) === undefined &&
          (named("ForeignKey", action.name) !== undefined ||
            indexes.has(foldKey(action.name)) ||
            (primary !== undefined && foldKey(action.name) === "primary"));
        if (other) {
          // The name may denote a key or foreign key that exists: no single missing constraint
          // identity is proven, so the diagnostic carries none and a retarget refuses.
          refuse(
            action,
            "UndeclaredConstraint",
            `${action.name} is not a CHECK of ${label}, and DROP CONSTRAINT of a key or foreign key is not supported yet: write DROP FOREIGN KEY, DROP INDEX or DROP PRIMARY KEY`,
          );
        } else {
          dropNamed(action, "Check", action.name);
        }
        break;
      }
      case "DropIndex": {
        if (foldKey(action.name) === "primary") {
          dropPrimary(action);
          break;
        }
        const key = index(action, action.name);
        if (key !== undefined) {
          dropped.add(key);
        }
        break;
      }
      case "RenameIndex": {
        const key = index(action, action.name);
        if (key !== undefined) {
          renamed.set(key, { action, name: action.target });
        }
        break;
      }
    }
  }

  // Index names are free once every drop and rename has applied.
  const taken = new Set([...indexes].filter((key) => !dropped.has(key) && !renamed.has(key)));
  for (const { action, name } of renamed.values()) {
    checkIndexName(name, taken, label, (code, message) => refuse(action, code, message));
    taken.add(foldKey(name));
  }

  const touched = (key: string) => dropped.has(key) || renamed.has(key);
  const kept = (table.indexes ?? []).flatMap((item) => {
    if (dropped.has(item.key)) {
      return [];
    }
    const next = renamed.get(item.key);
    return [next === undefined ? item : { ...item, key: foldKey(next.name), name: next.name }];
  });
  for (const key of live) {
    const next = renamed.get(foldKey(key.name));
    if (next !== undefined && !key.modeled) {
      kept.push(generatedIndex(next.name, key.columns));
    }
  }
  const pruned = withIndexes(
    {
      ...table,
      columns: table.columns.map((column) =>
        column.constraints.some((item) => removed.has(item))
          ? { ...column, constraints: column.constraints.filter((item) => !removed.has(item)) }
          : column,
      ),
      constraints: table.constraints.filter((item) => !removed.has(item)),
    },
    kept,
  );
  const remaining = live.filter((key) => !touched(foldKey(key.name)));
  const adopted = [...removed].some((item) => item.kind === "ForeignKey")
    ? adoptKeys(table, pruned, remaining, rules.usableKeyPart)
    : { live: remaining, table: pruned };
  return { ...adopted, names, removed };
};

/**
 * The generated keys after a statement adds the foreign keys `added`: as in `CREATE TABLE`, no key
 * is kept that an index, a key with more columns or a later one with the same columns covers.
 * `indexes` are the table's, and lose the generated keys that go.
 */
export const addGeneratedKeys = (
  primary: readonly SchemaValue[] | undefined,
  indexes: readonly DatabaseIndex[],
  live: readonly LiveKey[],
  added: readonly { readonly action: AlterTableAction; readonly element: ForeignKeyElement }[],
  spelling: (column: string) => string,
  label: string,
  refuse: Fail,
  rules: ModelRules,
): { readonly indexes: readonly DatabaseIndex[]; readonly live: readonly LiveKey[] } => {
  const modeled = new Set(live.filter((key) => key.modeled).map((key) => foldKey(key.name)));
  const explicit = [
    ...(primary === undefined ? [] : [primary]),
    ...coveringTerms(indexes.filter((index) => !modeled.has(index.key))),
  ];
  const candidates = [
    ...live.map((key) => ({ columns: key.columns, key })),
    ...added.map((item) => ({ added: item, columns: item.element.columns.map(foldKey) })),
  ];
  const survivors = new Set(surviving(candidates, explicit, rules.usableKeyPart));
  const gone = new Set(
    candidates.flatMap((item) =>
      "key" in item && !survivors.has(item) ? [foldKey(item.key.name)] : [],
    ),
  );
  const next = indexes.filter((index) => !(modeled.has(index.key) && gone.has(index.key)));
  const keys: LiveKey[] = [];
  const taken = new Set(["primary", ...next.map((index) => index.key)]);
  for (const item of candidates) {
    if (survivors.has(item) && "key" in item) {
      keys.push(item.key);
      taken.add(foldKey(item.key.name));
    }
  }
  for (const item of candidates) {
    if (!survivors.has(item) || !("added" in item)) {
      continue;
    }
    const { action, element } = item.added;
    const declared = element.constraint ?? element.name;
    let name = declared ?? spelling(item.columns[0]!);
    if (declared === undefined) {
      for (let suffix = 2; taken.has(foldKey(name)); suffix++) {
        name = `${spelling(item.columns[0]!)}_${suffix}`;
      }
    } else {
      checkIndexName(declared, taken, label, (code, message) => refuse(action, code, message));
    }
    taken.add(foldKey(name));
    keys.push({
      columns: item.columns,
      foreignKey: element.constraint ?? `(${element.columns.join(", ")})`,
      name,
    });
  }
  return { indexes: next, live: keys };
};

/**
 * Gives the new `CHECK`s and foreign keys that declare no name the names the server gives them in
 * `ALTER TABLE` (`addedNames`), and writes in the model every name that its position no longer
 * derives. `previous` holds the names the table's constraints keep; `added`, in statement order,
 * the new ones; `dropped` the foreign keys the statement drops.
 */
export const nameConstraints = (
  table: DatabaseTable,
  previous: ReadonlyMap<Constraint, NamedConstraint>,
  added: readonly Constraint[],
  dropped: readonly string[],
  rules: ModelRules,
): {
  readonly names: readonly string[];
  readonly renamed: boolean;
  readonly table: DatabaseTable;
} => {
  const live = new Map<Constraint, string>();
  const known: Pick<NamedConstraint, "kind" | "name">[] = [];
  for (const [item, named] of previous) {
    live.set(item, named.name);
    known.push(named);
  }
  const taken = new Set(
    [
      ...known.map((item) => item.name),
      ...added.flatMap((item) => {
        const declared = item.properties["name"];
        return typeof declared === "string" ? [declared] : [];
      }),
    ].map(foldKey),
  );
  for (const item of added) {
    const declared = item.properties["name"];
    const kind = item.kind as NamedConstraint["kind"];
    if (typeof declared === "string") {
      live.set(item, declared);
      continue;
    }
    const column = table.columns.find((entry) => entry.constraints.includes(item))?.name;
    const name = (kind === "Check" ? rules.addedNames.check : rules.addedNames.foreignKey)({
      ...(column === undefined ? {} : { column }),
      constraint: item,
      dropped,
      previous: [...known],
      table: table.name,
      taken: (candidate) => taken.has(foldKey(candidate)),
    });
    live.set(item, name);
    known.push({ kind, name });
    taken.add(foldKey(name));
  }
  let result = table;
  let renamed = false;
  for (let changed = true; changed;) {
    changed = false;
    for (const { column, constraint, derived, name } of constraintNames(
      result,
      rules.derivedNames,
    )) {
      const expected = live.get(constraint);
      // An attribute of a column takes its name from the column.
      const follows = column !== undefined && rules.columnChecks === "attribute";
      if (!derived || follows || expected === undefined || expected === name) {
        continue;
      }
      const written = { ...constraint, properties: { name: expected, ...constraint.properties } };
      live.set(written, expected);
      const replace = (item: Constraint) => (item === constraint ? written : item);
      result = {
        ...result,
        columns: result.columns.map((column): DatabaseColumn =>
          column.constraints.includes(constraint)
            ? { ...column, constraints: column.constraints.map(replace) }
            : column,
        ),
        constraints: result.constraints.map(replace),
      };
      changed = renamed = true;
      break;
    }
  }
  const names = constraintNames(result, rules.derivedNames).map((item) => item.name);
  return { names, renamed, table: result };
};

/** Whether the table's primary key or a unique index without prefix is on exactly `columns`. */
const hasReferencedKey = (table: DatabaseTable, columns: readonly string[]): boolean => {
  const matches = (parts: readonly SchemaValue[], prefixes: boolean) =>
    parts.length === columns.length &&
    parts.every((part, i) => {
      const term = part as { readonly column?: string; readonly length?: SchemaValue };
      return term.column === columns[i] && (prefixes || term.length === undefined);
    });
  const primary = primaryParts(table);
  return (
    (primary !== undefined && matches(primary, true)) ||
    (table.indexes ?? []).some((index) => index.unique && matches(index.terms, false))
  );
};

const serves = (
  table: DatabaseTable,
  live: readonly LiveKey[],
  columns: readonly string[],
  usable: UsableKeyPart,
): boolean => {
  const primary = primaryParts(table);
  return [
    ...(primary === undefined ? [] : [primary]),
    ...coveringTerms(table.indexes ?? []),
    ...live.map((key) => key.columns.map((column) => ({ column }))),
  ].some((terms) => covers(terms, columns, usable));
};

/**
 * Refuses a statement that drops a key some foreign key needs: an index of its own table, or the
 * primary or unique key it references, without another that serves it. `foreignKeys` are those
 * that remain after the statement, with their columns before and after it.
 */
export const checkNeededKeys = (
  action: AlterTableAction,
  before: { readonly live: readonly LiveKey[]; readonly table: DatabaseTable },
  after: { readonly live: readonly LiveKey[]; readonly table: DatabaseTable },
  tables: readonly DatabaseTable[],
  removed: ReadonlySet<Constraint>,
  renamed: (column: string) => string,
  refuse: Fail,
  usable: UsableKeyPart,
): void => {
  const self = tableKey(before.table.identity);
  for (const other of tables) {
    const own = tableKey(other.identity) === self;
    for (const item of own ? before.table.constraints : other.constraints) {
      if (item.kind !== "ForeignKey" || removed.has(item)) {
        continue;
      }
      const columns = columnsOf(item, "columns");
      const label = `foreign key ${String(item.properties["name"] ?? `(${columns.join(", ")})`)}${own ? "" : ` of table ${relationLabel(other.identity)}`}`;
      if (
        own &&
        serves(before.table, before.live, columns, usable) &&
        !serves(after.table, after.live, columns.map(renamed), usable)
      ) {
        refuse(action, "DependentObject", `${label} needs the index, and no other serves it`);
      }
      const target = relationIdentity(
        item.properties["database"] as string | undefined,
        item.properties["table"] as string,
      );
      const referenced = columnsOf(item, "referencedColumns");
      if (
        tableKey(target) === self &&
        hasReferencedKey(before.table, referenced) &&
        !hasReferencedKey(after.table, referenced.map(renamed))
      ) {
        refuse(
          action,
          "DependentObject",
          `${label} references the key, and no other unique key serves it`,
        );
      }
    }
  }
};

/**
 * Reports why a new foreign key's parent table, columns or key are missing. `tables` are the
 * managed tables the statement can reference, `table` included. `context` holds what lies beyond
 * them (MYF-03 S2b): the reached external declarations, which resolve as parents under the Option
 * A key rules (`checkExternalReference`); the live managed relations and views, case-folded, which
 * take precedence over any external lookup so the base managed diagnostic is preserved; and the
 * dated declaration events, for forward references. A reached or later external whose database or
 * name spelling differs only by case is a CaseMismatch, not a resolution and not a missing object.
 * A target in none of these — a later external declaration with an exact key included — is
 * undeclared.
 */
export const checkReference = (
  constraint: Constraint,
  table: DatabaseTable,
  tables: readonly DatabaseTable[],
  report: Report,
  context: ReferenceContext,
): void => {
  const target = relationIdentity(
    constraint.properties["database"] as string | undefined,
    constraint.properties["table"] as string,
  );
  const key = tableKey(target);
  const parent =
    key === tableKey(table.identity)
      ? table
      : tables.find((item) => tableKey(item.identity) === key);
  const label = relationLabel(target);
  if (parent === undefined) {
    if (!context.managedCaseKeys.has(externalReferencePartKey(target))) {
      const external = context.externals.byKey.get(key);
      if (external !== undefined) {
        // Review turn 21 blocker 2: an exact match against a seed whose database may alias a
        // live managed namespace is ambiguous — refused before any validation attribution or
        // use recording, as in the CREATE TABLE and view paths. The seed stays visible and the
        // ambiguity clears when the namespace is dropped.
        const ambiguous =
          target.schema === undefined ? undefined : context.ambiguousSeeds?.get(key);
        if (ambiguous !== undefined) {
          report(
            "UnprovenCaseAlias",
            `table ${label} whose database ${target.schema} may alias the managed database ${ambiguous}: no Unicode fold is proven for their non-ASCII spellings, so the possible case alias is refused; write the exact stored spelling`,
          );
          return;
        }
        checkExternalReference(constraint, external, report);
        // The use is recorded at the reference statement, whether or not the reference itself
        // is clean: a failing replay never reports (MYF-03 S4, ADR 0038 Decision 1).
        context.recordUse?.(external, columnsOf(constraint, "referencedColumns"));
        return;
      }
      const variant = caseVariantExternal(context.externals, target);
      if (variant !== undefined) {
        report(
          "CaseMismatch",
          `table ${label} is declared as ${relationLabel(variant.identity)}: the spellings differ only by case`,
        );
        return;
      }
      const forward = forwardExternalDeclaration(context.events, context.position, target);
      if (forward !== undefined && !forward.exact) {
        report(
          "CaseMismatch",
          `table ${label} is declared as ${relationLabel(forward.event.identity)}: the spellings differ only by case`,
        );
        return;
      }
      // Fail-closed non-ASCII (decision 2026-12-25 item 11): as in the CREATE TABLE and view
      // paths, an unresolved reference that may alias a non-ASCII spelling is refused with the
      // dedicated diagnostic — never an ordinary absence (UndeclaredTable below) that the
      // script-diagnostics adapter could suppress as a missing external. It runs only when no
      // later declaration case-matches at all: an exact forward declaration keeps the established
      // UndeclaredTable below (source order). The managed-precedence guard above uses the same
      // fail-closed part key, and purely managed contexts involve no externals.
      if (forward === undefined) {
        const alias = nonAsciiAliasCandidate(context.externals, context.events, target);
        if (alias !== undefined) {
          report("UnprovenCaseAlias", `table ${label} ${nonAsciiAliasReason(alias, target)}`);
          return;
        }
      }
    }
    report("UndeclaredTable", `table ${label} is not declared by an earlier statement`, undefined, {
      table: target,
    });
    return;
  }
  const referenced = columnsOf(constraint, "referencedColumns");
  const absent = referenced.find((name) => !parent.columns.some((column) => column.key === name));
  if (absent !== undefined) {
    report("UndeclaredColumn", `${absent} is not a column of ${label}`, absent, {
      column: absent,
      table: target,
    });
  } else if (referenced.length !== columnsOf(constraint, "columns").length) {
    report("IncompatibleChange", "the foreign key and its reference differ in column count");
  } else if (!hasReferencedKey(parent, referenced)) {
    report(
      "MissingReferencedKey",
      `table ${label} has no primary key or unique index on (${referenced.join(", ")})`,
    );
  }
};
