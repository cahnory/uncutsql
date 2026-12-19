// Access methods in a migration (ADR 0073 Decisions 2.5 and 6.8). PostgreSQL has no `ALTER ACCESS
// METHOD`: a changed handler or kind is a drop and a create. A method is created after its handler
// function and before the relations that use it, and dropped once none uses it.

import type { DatabaseAccessMethod, MigrationProcedure } from "@uncutsql/core";

import type { CreateAccessMethod } from "../codecs/access-method.ts";
import { accessMethodStatements } from "../model/access-method-statements.ts";
import type { MigrationOperation } from "./plan.ts";

/** The operations of the access methods, by the place they run in. */
export interface AccessMethodOperations {
  /** Methods that the after model adds: created before the column and property work that may use them. */
  readonly creates: readonly MigrationOperation[];
  /** Methods that the after model removes: dropped once their relations changed or went. */
  readonly drops: readonly MigrationOperation[];
  /** The handlers of the methods that this migration drops or recreates, as `[schema, name]`. */
  readonly handlers: readonly (readonly [string | undefined, string])[];
  /** Table methods whose handler or kind changes: `DROP` then `CREATE`, with their dependents moved around them. */
  readonly recreates: ReadonlyMap<
    string,
    { readonly create: MigrationOperation; readonly drop: MigrationOperation }
  >;
}

const handlerOf = (method: DatabaseAccessMethod) => {
  const handler = method.definition["postgresql:handler"] as
    | { readonly name: string; readonly schema: string }
    | undefined;
  return handler === undefined ? undefined : ([handler.schema, handler.name] as const);
};

/**
 * Groups the access method procedures: a method both dropped and created (a kind change) or altered
 * (a handler change) is recreated; a table method is recreated through heap (Decision 6.8).
 */
export const accessMethodOperations = ({
  after,
  procedures,
}: {
  readonly after: readonly DatabaseAccessMethod[];
  readonly procedures: readonly MigrationProcedure[];
}): AccessMethodOperations => {
  const written = accessMethodStatements(after);
  const statements: ReadonlyMap<string, CreateAccessMethod> =
    "error" in written ? new Map() : written.byName;
  const create = (name: string): MigrationOperation => ({
    _tag: "CreateAccessMethod",
    definition: statements.get(name)!,
  });
  const drop = (name: string): MigrationOperation => ({ _tag: "DropAccessMethod", name });
  const dropped = new Map<string, DatabaseAccessMethod>();
  const created = new Set<string>();
  const altered = new Map<string, DatabaseAccessMethod>();
  for (const procedure of procedures) {
    if (procedure._tag === "DropAccessMethod") {
      dropped.set(procedure.accessMethod.name, procedure.accessMethod);
    } else if (procedure._tag === "CreateAccessMethod") {
      created.add(procedure.accessMethod.name);
    } else if (procedure._tag === "AlterAccessMethod") {
      altered.set(procedure.after.name, procedure.before);
    }
  }
  const recreates = new Map<
    string,
    { readonly create: MigrationOperation; readonly drop: MigrationOperation }
  >();
  const creates: MigrationOperation[] = [];
  const drops: MigrationOperation[] = [];
  const handlers: (readonly [string | undefined, string])[] = [];
  const old = (name: string) => dropped.get(name) ?? altered.get(name);
  for (const name of new Set([...dropped.keys(), ...created, ...altered.keys()])) {
    const before = old(name);
    const isCreated = created.has(name) || altered.has(name);
    const isDropped = dropped.has(name) || altered.has(name);
    if (before !== undefined) {
      const handler = handlerOf(before);
      if (handler !== undefined) {
        handlers.push(handler);
      }
    }
    if (isCreated && isDropped) {
      recreates.set(name, { create: create(name), drop: drop(name) });
    } else if (isCreated) {
      creates.push(create(name));
    } else {
      drops.push(drop(name));
    }
  }
  // Drops run in the reverse of the order the methods are created in.
  return { creates, drops: drops.toReversed(), handlers, recreates };
};

type AlterTableOperation = Extract<MigrationOperation, { readonly _tag: "AlterTable" }>;
type AlterViewOperation = Extract<MigrationOperation, { readonly _tag: "AlterMaterializedView" }>;

/** The method a `SET ACCESS METHOD` operation names, when it sets one of `names`. */
const setsMethod = (operation: MigrationOperation, names: ReadonlySet<string>): boolean => {
  if (operation._tag === "AlterTable") {
    const action = (operation as AlterTableOperation).action;
    return (
      action._tag === "SetAccessMethod" && action.method !== undefined && names.has(action.method)
    );
  }
  if (operation._tag === "AlterMaterializedView") {
    const { statement } = operation as AlterViewOperation;
    return (
      statement._tag === "AlterMaterializedView" &&
      statement.actions.some(
        (action) =>
          action._tag === "SetAccessMethod" &&
          action.method !== undefined &&
          names.has(action.method),
      )
    );
  }
  return false;
};

/**
 * Splits the property changes into those that set a recreated method, which wait for its `CREATE`
 * (a relation cannot take a method that is dropped meanwhile), and the others. A materialized view
 * statement that holds other actions too is split by action.
 */
export const splitMethodSettings = (
  operations: readonly MigrationOperation[],
  names: ReadonlySet<string>,
): {
  readonly kept: readonly MigrationOperation[];
  readonly moved: readonly MigrationOperation[];
} => {
  if (names.size === 0) {
    return { kept: operations, moved: [] };
  }
  const kept: MigrationOperation[] = [];
  const moved: MigrationOperation[] = [];
  for (const operation of operations) {
    if (!setsMethod(operation, names)) {
      kept.push(operation);
    } else if (operation._tag === "AlterTable") {
      moved.push(operation);
    } else {
      const { statement } = operation as AlterViewOperation;
      if (statement._tag !== "AlterMaterializedView") {
        kept.push(operation);
        continue;
      }
      const [set, rest] = [
        statement.actions.filter(
          (action) =>
            action._tag === "SetAccessMethod" &&
            action.method !== undefined &&
            names.has(action.method),
        ),
        statement.actions.filter(
          (action) =>
            !(
              action._tag === "SetAccessMethod" &&
              action.method !== undefined &&
              names.has(action.method)
            ),
        ),
      ];
      moved.push({ _tag: "AlterMaterializedView", statement: { ...statement, actions: set } });
      if (rest.length) {
        kept.push({ _tag: "AlterMaterializedView", statement: { ...statement, actions: rest } });
      }
    }
  }
  return { kept, moved };
};
