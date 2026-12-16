// The expand, fill and contract layout of a draft with a removal or a type change answered
// `migrate` (ADR 0047 Decisions 2 and 3) or with carried statements (ADR 0050 Decision 1).
// Nothing here applies to another migration.

import type {
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  MigratedSubject,
  TableIdentity,
} from "@uncutsql/core";

import { hasOwnIndex } from "../model/constraints.ts";
import { defaultNamespace, nameTooLong } from "../model/identity.ts";
import { resolvedTableKey, retarget, tableConstraintNames } from "./names.ts";
import type { MigrationDiagnostic, MigrationOperation } from "./plan.ts";

/** The line of a phased script that the data step replaces. */
export const fillPoint = "-- Fill: write the data step here.";

export const temporaryName = (name: string): string => `__uncutsql_old_${name}`;

/**
 * A column without the restrictions that the fill's data must satisfy afterwards. The default, the
 * generation and the identity stay, and so does the `NOT NULL` that an identity cannot be without.
 */
export const relaxedColumn = (column: DatabaseColumn): DatabaseColumn => {
  const identity = column.constraints.some((item) => item.kind === "Identity");
  return {
    ...column,
    constraints: column.constraints.filter(
      ({ kind }) =>
        !["Check", "PrimaryKey", "References", "Unique"].includes(kind) &&
        (kind !== "NotNull" || identity),
    ),
  };
};

type Identity = { readonly name: string; readonly schema: string };

const identityOf = (identity: TableIdentity): Identity => ({
  name: identity.name,
  schema: identity.schema ?? defaultNamespace,
});

const text = ({ name, schema }: Identity) => `${schema}.${name}`;

/** The indexes and key constraints of a table: relations of its schema besides itself. */
const attached = (table: DatabaseTable) => {
  const { schema } = identityOf(table.identity);
  return [
    ...(table.indexes ?? []).map((index) => ({
      identity: { name: index.name, schema },
      kind: "index" as const,
    })),
    ...tableConstraintNames(table)
      .filter((item) => hasOwnIndex(item.kind))
      .map((item) => ({ identity: { name: item.name, schema }, kind: "constraint" as const })),
  ];
};

/** Every relation and type name of a model, by `resolvedTableKey`. */
const namesOf = (model: DatabaseSchema): ReadonlySet<string> =>
  new Set(
    [
      ...[
        ...model.tables,
        ...(model.views ?? []),
        ...(model.sequences ?? []),
        ...(model.enums ?? []),
      ].map((item) => identityOf(item.identity)),
      ...model.tables.flatMap((table) => attached(table).map((item) => item.identity)),
    ].map(resolvedTableKey),
  );

/** A name that expand takes, with the change that takes it. */
export interface TakenName {
  readonly change: string;
  readonly identity: TableIdentity;
  readonly namespaces: readonly ("relation" | "type")[];
}

/** The names that expand takes through its operations (views are placed where theirs is free). */
export const takenNames = (operations: readonly MigrationOperation[]): readonly TakenName[] =>
  operations.flatMap((operation): readonly TakenName[] => {
    const take = (
      verb: string,
      identity: Identity,
      namespaces: TakenName["namespaces"],
    ): readonly TakenName[] => [{ change: `${verb} ${text(identity)}`, identity, namespaces }];
    switch (operation._tag) {
      case "CreateTable":
        return take("creating table", identityOf(operation.definition), ["relation", "type"]);
      case "CreateSequence":
        return take("creating sequence", identityOf(operation.definition), ["relation"]);
      case "CreateType":
        return take("creating type", identityOf(operation.definition), ["type"]);
      case "CreateDomain":
        return take("creating domain", identityOf(operation.definition), ["type"]);
      case "RenameType":
        return take(
          "renaming a type to",
          { ...identityOf(operation.type), name: operation.target },
          ["type"],
        );
      case "RenameTable":
        return take(
          "renaming a table to",
          { ...identityOf(operation.table), name: operation.target },
          ["relation", "type"],
        );
      case "SetTableSchema":
        return take(
          "moving a table to",
          { name: identityOf(operation.table).name, schema: operation.schema },
          ["relation", "type"],
        );
      case "AlterSequence":
        return operation.action._tag === "Rename"
          ? take(
              "renaming a sequence to",
              { ...identityOf(operation.sequence), name: operation.action.target },
              ["relation"],
            )
          : [];
      default:
        return [];
    }
  });

/**
 * A column of a kept table that expand adds again, with its new type or its rebuilt enum (ADR 0047
 * Decisions 3 and 4).
 */
export interface RetypedColumn {
  readonly after: DatabaseTable;
  readonly before: DatabaseTable;
  /** Source column name. */
  readonly column: string;
  /** The name the old column has until contract drops it: temporary when the name is reused. */
  readonly old: string;
}

export interface TemporaryNames {
  readonly columnRenames: readonly MigrationOperation[];
  readonly diagnostics: readonly MigrationDiagnostic[];
  /** The `resolvedTableKey`s of the names that an object holds until contract. */
  readonly held: ReadonlySet<string>;
  /** The temporary renames, which open expand. */
  readonly renames: readonly MigrationOperation[];
  /** The temporary name of each renamed removed table, by `resolvedTableKey` of its old name. */
  readonly tables: ReadonlyMap<string, TableIdentity>;
  /** The temporary renames of a tail re-creation, after the renames back to the parent names. */
  readonly tailRenames: readonly MigrationOperation[];
}

/**
 * Renames out of the way each removed table answered `migrate` whose name the desired schema
 * reuses and each re-added column that keeps its name, checks the temporary names of rebuilt enum
 * types (renamed with the other enum changes), and refuses the names that expand needs while
 * another object still holds them.
 */
export const temporaryNames = ({
  after,
  before,
  droppedEnums,
  droppedSequences,
  droppedTables,
  droppedViews,
  identityNames,
  migrated,
  rebuiltTypes,
  retyped,
  tail,
  taken,
}: {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  readonly droppedEnums: readonly TableIdentity[];
  readonly droppedSequences: readonly TableIdentity[];
  readonly droppedTables: readonly TableIdentity[];
  readonly droppedViews: readonly TableIdentity[];
  /** The identity sequences and NOT NULL constraints that a tail re-creation renames. */
  readonly identityNames: readonly {
    readonly kind: "constraint" | "sequence";
    readonly name: string;
    readonly table: TableIdentity;
  }[];
  readonly migrated: readonly MigratedSubject[];
  /** The old identities of the rebuilt enum types. */
  readonly rebuiltTypes: readonly TableIdentity[];
  readonly retyped: readonly RetypedColumn[];
  /** The columns of a tail re-creation, `column` being the name the parent gives them. */
  readonly tail: readonly RetypedColumn[];
  readonly taken: readonly TakenName[];
}): TemporaryNames => {
  const diagnostics: MigrationDiagnostic[] = [];
  const renames: MigrationOperation[] = [];
  const tables = new Map<string, TableIdentity>();
  const existing = new Set([...namesOf(before), ...namesOf(after)]);
  const reused = namesOf(after);
  /** The temporary name of an object, with its diagnostic when PostgreSQL cannot use it. */
  const temporary = (
    kind: string,
    identity: Identity,
    table: Identity,
    column?: { readonly name: string; readonly taken: boolean },
  ): string => {
    const name = temporaryName(column?.name ?? identity.name);
    const subject = column === undefined ? text(identity) : `${text(identity)}.${column.name}`;
    const refuse = (code: "TemporaryNameCollision" | "TemporaryNameTooLong", reason: string) =>
      diagnostics.push({
        code,
        ...(column === undefined ? {} : { column: column.name }),
        message: `Cannot rename ${kind} ${subject} out of the way to ${JSON.stringify(name)}: ${reason}`,
        table,
      });
    if (nameTooLong(name)) {
      refuse(
        "TemporaryNameTooLong",
        "the name is longer than PostgreSQL's 63 bytes; rename the object in an earlier migration",
      );
    } else if (column?.taken ?? existing.has(resolvedTableKey({ name, schema: identity.schema }))) {
      refuse("TemporaryNameCollision", "that name already exists; rename or drop its object first");
    }
    return name;
  };

  for (const identity of rebuiltTypes.map(identityOf)) {
    temporary("type", identity, identity);
  }

  for (const item of identityNames) {
    const table = identityOf(item.table);
    temporary(item.kind, { name: item.name, schema: table.schema }, table);
  }

  const renameAside = (item: RetypedColumn): readonly MigrationOperation[] => {
    if (item.old === item.column) {
      return [];
    }
    const table = identityOf(item.after.identity);
    temporary("column", table, table, {
      name: item.column,
      taken: [item.before, item.after].some(({ columns }) =>
        columns.some((column) => column.name === item.old),
      ),
    });
    return [
      {
        _tag: "AlterTable",
        action: { _tag: "RenameColumn", column: item.column, target: item.old },
        table,
      },
    ];
  };
  const columnRenames = retyped.flatMap(renameAside);
  const tailRenames = tail.flatMap(renameAside);

  const migratedTables = new Set(
    migrated.flatMap((subject) =>
      "enum" in subject || subject.column !== undefined
        ? []
        : [resolvedTableKey(identityOf(subject.table))],
    ),
  );
  const dropped = new Set(droppedTables.map(resolvedTableKey));
  for (const identity of droppedTables.map(identityOf)) {
    const key = resolvedTableKey(identity);
    if (migratedTables.has(key) && reused.has(key)) {
      const target = temporary("table", identity, identity);
      tables.set(key, { name: target, schema: identity.schema });
      renames.push({ _tag: "RenameTable", table: identity, target });
    }
  }

  interface Holder {
    readonly change: string;
    /** A key constraint of a renamed table, which can be renamed too. */
    readonly constraint?: { readonly name: string; readonly table: Identity };
  }
  const relations = new Map<string, Holder>();
  const types = new Map<string, Holder>();
  const hold = (map: Map<string, Holder>, identity: TableIdentity, holder: Holder) =>
    map.set(resolvedTableKey(identityOf(identity)), holder);
  const survivingNames = new Set(
    after.tables.flatMap((table) => attached(table).map((item) => resolvedTableKey(item.identity))),
  );
  for (const table of before.tables) {
    const identity = identityOf(table.identity);
    const key = resolvedTableKey(identity);
    const removed = dropped.has(key);
    const temporaryTable = tables.get(key);
    const change = `dropping table ${text(identity)}`;
    if (removed && temporaryTable === undefined) {
      hold(relations, identity, { change });
      hold(types, identity, { change });
    }
    for (const item of attached(table)) {
      if (!removed && survivingNames.has(resolvedTableKey(item.identity))) {
        continue;
      }
      hold(relations, item.identity, {
        change: removed ? change : `dropping or renaming ${item.kind} ${text(item.identity)}`,
        ...(temporaryTable !== undefined && item.kind === "constraint"
          ? {
              constraint: {
                name: item.identity.name,
                table: { name: temporaryTable.name, schema: identity.schema },
              },
            }
          : {}),
      });
    }
  }
  for (const view of droppedViews) {
    const change = `dropping view ${text(identityOf(view))}`;
    hold(relations, view, { change });
    hold(types, view, { change });
  }
  for (const sequence of droppedSequences) {
    hold(relations, sequence, { change: `dropping sequence ${text(identityOf(sequence))}` });
  }
  for (const type of droppedEnums) {
    hold(types, type, { change: `dropping type ${text(identityOf(type))}` });
  }

  const renamedConstraints = new Set<string>();
  for (const name of taken) {
    const identity = identityOf(name.identity);
    const key = resolvedTableKey(identity);
    const holder = name.namespaces
      .map((namespace) => (namespace === "relation" ? relations : types).get(key))
      .find((item) => item !== undefined);
    if (holder === undefined) {
      continue;
    }
    if (holder.constraint === undefined) {
      diagnostics.push({
        code: "UnsatisfiableOrder",
        message: `${name.change} runs before the fill, but ${holder.change} runs after it and holds the name until then; make the two changes in separate migrations`,
        table: identity,
      });
    } else if (!renamedConstraints.has(key)) {
      renamedConstraints.add(key);
      const { constraint } = holder;
      renames.push({
        _tag: "AlterTable",
        action: {
          _tag: "RenameConstraint",
          name: constraint.name,
          target: temporary(
            "constraint",
            { name: constraint.name, schema: constraint.table.schema },
            constraint.table,
          ),
        },
        table: constraint.table,
      });
    }
  }
  return {
    columnRenames,
    diagnostics,
    held: new Set([...relations.keys(), ...types.keys()]),
    renames,
    tables,
    tailRenames,
  };
};

/**
 * A contract operation planned to run before the renames, with the names that expand gave the
 * objects it works on.
 */
export const afterRenames =
  ({
    columns,
    sequences,
    tables,
  }: {
    /** Old column name → new one, by `resolvedTableKey` of the old table. */
    readonly columns: ReadonlyMap<string, ReadonlyMap<string, string>>;
    /** New name by `resolvedTableKey` of the old one. */
    readonly sequences: ReadonlyMap<string, string>;
    /** Target identity by `resolvedTableKey` of the old one. */
    readonly tables: ReadonlyMap<string, TableIdentity>;
  }) =>
  (operation: MigrationOperation): MigrationOperation => {
    const moved = (identity: TableIdentity): TableIdentity => {
      const target = tables.get(resolvedTableKey(identity));
      return target === undefined ? identity : retarget(identity, target);
    };
    switch (operation._tag) {
      case "DropTables":
        return { ...operation, tables: operation.tables.map((table) => moved(table)) };
      case "DropTrigger":
        return { ...operation, table: moved(operation.table) };
      case "AlterSequence":
        return {
          ...operation,
          sequence: {
            ...operation.sequence,
            name: sequences.get(resolvedTableKey(operation.sequence)) ?? operation.sequence.name,
          },
        };
      case "AlterTable": {
        const { action } = operation;
        const column =
          "column" in action && typeof action.column === "string"
            ? columns.get(resolvedTableKey(operation.table))?.get(action.column)
            : undefined;
        return {
          ...operation,
          action: column === undefined ? action : ({ ...action, column } as typeof action),
          table: moved(operation.table),
        };
      }
      default:
        return operation;
    }
  };

/**
 * The names of the subjects of the fill comment. `labels` names enum labels too: a down lists the
 * ones it re-creates, while up's removed labels have their rows in the re-added columns.
 */
export const fillSubjects = (
  migrated: readonly MigratedSubject[],
  tables: ReadonlyMap<string, TableIdentity>,
  labels = false,
): readonly string[] =>
  migrated.flatMap((subject) => {
    if ("enum" in subject) {
      return labels
        ? [`${text(identityOf(subject.enum))} value '${subject.value.replaceAll("'", "''")}'`]
        : [];
    }
    const identity = identityOf(subject.table);
    const target = tables.get(resolvedTableKey(identity));
    const table = text(target === undefined ? identity : identityOf(retarget(identity, target)));
    return subject.column === undefined ? `table ${table}` : `${table}.${subject.column}`;
  });
