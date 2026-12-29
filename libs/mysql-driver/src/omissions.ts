// The omissions of `extract` (ADR 0065 Decision 11): the units that cannot be written and those
// that depend on them.
import { dependentUnits } from "@uncutsql/core";
import type {
  DatabaseSchema,
  ExtractOmission,
  TableIdentity,
  UnitDependency,
} from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import { unitKey } from "./inspect.ts";
import type { Refusal } from "./inspect.ts";

/** One thing a view reads. */
export interface ViewReading {
  readonly database: string;
  /** Absent for a relation the server no longer has. */
  readonly kind?: "function" | "table" | "view";
  readonly readsDatabase: string;
  readonly readsName: string;
  readonly view: string;
}

export interface Omissions {
  readonly omitted: readonly ExtractOmission[];
  /** The addresses of the omitted units (see `unitKey`). */
  readonly units: ReadonlySet<string>;
}

/** The groups of nodes that reach each other, of two or more, by Tarjan's algorithm. */
const loops = (edges: ReadonlyMap<string, readonly string[]>): readonly ReadonlySet<string>[] => {
  const found: ReadonlySet<string>[] = [];
  const order = new Map<string, number>();
  const stack: string[] = [];
  const stacked = new Set<string>();
  /** The earliest node of the stack that `node` reaches. */
  const visit = (node: string): number => {
    const index = order.size;
    order.set(node, index);
    stack.push(node);
    stacked.add(node);
    let low = index;
    for (const next of edges.get(node) ?? []) {
      if (!order.has(next)) {
        low = Math.min(low, visit(next));
      } else if (stacked.has(next)) {
        low = Math.min(low, order.get(next)!);
      }
    }
    if (low === index) {
      const group = stack.splice(stack.lastIndexOf(node));
      for (const member of group) {
        stacked.delete(member);
      }
      if (group.length > 1) {
        found.push(new Set(group));
      }
    }
    return low;
  };
  for (const node of edges.keys()) {
    if (!order.has(node)) {
      visit(node);
    }
  }
  return found;
};

/**
 * Omits the units that `refusals` drop, the views that read a relation the server no longer has,
 * the tables of other databases that a table or view reads, the tables that reference each other
 * in a loop (a self-reference is none), and every unit that depends on an omitted one. `database`
 * is the connection database and `schema` the inspected model, whose namespaces are the other
 * managed databases.
 */
export const omitUnits = (
  database: string,
  schema: DatabaseSchema,
  refusals: readonly Refusal[],
  readings: readonly ViewReading[],
): Omissions => {
  const managed = new Set([database, ...(schema.namespaces ?? []).map(({ name }) => name)]);
  const all: Refusal[] = [...refusals];
  const dropped = new Set(all.flatMap(({ unit }) => (unit === undefined ? [] : [unit])));
  const units = new Map<string, { readonly kind: string; readonly name: string }>();
  const dependencies: UnitDependency[] = [];

  const add = (kind: "table" | "view", identity: TableIdentity): string => {
    const owner = identity.schema ?? database;
    const unit = unitKey("relation", owner, identity.name);
    units.set(unit, { kind, name: `${owner}.${identity.name}` });
    if (owner !== database) {
      dependencies.push({ dependent: unit, referenced: unitKey("database", owner) });
    }
    return unit;
  };
  /** A table, view or function of a database that is not managed, refused once. */
  const external = (kind: string, unit: string, owner: string, name: string): void => {
    if (!dropped.has(unit)) {
      dropped.add(unit);
      all.push({ kind: `external ${kind}`, name: `${owner}.${name}`, unit });
    }
  };

  const tables = new Map(schema.tables.map((table) => [add("table", table.identity), table]));
  for (const view of schema.views ?? []) {
    add("view", view.identity);
  }

  const foreignKeys = new Map<string, { readonly name: string; readonly target: string }[]>();
  for (const [unit, table] of tables) {
    const owner = table.identity.schema ?? database;
    for (const { kind, properties } of table.constraints) {
      if (kind !== "ForeignKey") {
        continue;
      }
      const referencedDatabase = String(properties["database"] ?? database);
      const referencedName = String(properties["table"]);
      const target = unitKey("relation", referencedDatabase, referencedName);
      dependencies.push({ dependent: unit, referenced: target });
      if (!managed.has(referencedDatabase) && !dropped.has(unit)) {
        external("table", target, referencedDatabase, referencedName);
      }
      foreignKeys.set(unit, [
        ...(foreignKeys.get(unit) ?? []),
        { name: `${owner}.${table.name}.${String(properties["name"])}`, target },
      ]);
    }
  }

  for (const reading of readings) {
    const unit = unitKey("relation", reading.database, reading.view);
    const target = unitKey(
      reading.kind === "function" ? "function" : "relation",
      reading.readsDatabase,
      reading.readsName,
    );
    dependencies.push({ dependent: unit, referenced: target });
    if (!units.has(unit) || refusals.some((refusal) => refusal.unit === unit)) {
      continue;
    }
    if (reading.kind === undefined) {
      dropped.add(unit);
      all.push({
        detail: `${reading.readsDatabase}.${reading.readsName}`,
        kind: "view",
        name: units.get(unit)!.name,
        unit,
      });
    } else if (!managed.has(reading.readsDatabase)) {
      external(reading.kind, target, reading.readsDatabase, reading.readsName);
    }
  }

  const edges = new Map(
    [...tables.keys()]
      .filter((unit) => !dropped.has(unit))
      .map((unit) => [
        unit,
        (foreignKeys.get(unit) ?? [])
          .map(({ target }) => target)
          .filter((target) => target !== unit && tables.has(target) && !dropped.has(target)),
      ]),
  );
  for (const loop of loops(edges)) {
    const members = [...loop].map((unit) => units.get(unit)!.name).toSorted(compareCodePoints);
    for (const unit of loop) {
      for (const { name, target } of foreignKeys.get(unit) ?? []) {
        if (target !== unit && loop.has(target)) {
          all.push({
            detail: `loop of ${members.join(", ")}`,
            kind: "foreign key",
            name,
            unit,
          });
        }
      }
    }
  }

  const dependents = dependentUnits(all, units, dependencies);
  return {
    omitted: [
      ...all.map(({ detail, kind, name }): ExtractOmission => ({
        category: "unsupported",
        kind,
        name,
        ...(detail === undefined ? {} : { detail }),
      })),
      ...dependents.values(),
    ],
    units: new Set([
      ...all.flatMap(({ unit }) => (unit === undefined ? [] : [unit])),
      ...dependents.keys(),
    ]),
  };
};
