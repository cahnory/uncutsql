import { Effect } from "effect";

import { CodegenError, tableKey } from "@uncutsql/core";
import type { ColumnIdentity, SemanticDatabaseSchema } from "@uncutsql/core";
import { compareCodePoints } from "@uncutsql/core/utils";

import { createTypeScriptBrandIdentity } from "./brand.ts";
import type { ResolvedTypeScriptProfile } from "./profile.ts";
import type {
  TypeScriptApplicationSchema,
  TypeScriptColumn,
  TypeScriptNamedType,
  TypeScriptNonNullValueType,
  TypeScriptValueType,
} from "./schema.ts";
import { sameBase, withoutLimits, withoutNonFinite } from "./value-walk.ts";

const keyOf = (column: ColumnIdentity) => createTypeScriptBrandIdentity({ column, kind: "column" });

const nonNullMembers = (value: TypeScriptValueType) => {
  if (value.kind === "union") {
    return value.members.filter((member) => member.kind !== "null");
  }
  return value.kind === "null" ? [] : [value];
};

/** The non-null domain a brand wraps. Limits are never part of it. */
const baseOf = (value: TypeScriptValueType): TypeScriptNonNullValueType | undefined => {
  const [first, second, ...rest] = nonNullMembers(value);
  const base: TypeScriptNonNullValueType | undefined =
    first && second ? { kind: "union", members: [first, second, ...rest] } : first;
  return base && withoutLimits(base);
};

/** The limits to put back around the brand: only those of a sole non-null member. */
const limitsOf = (value: TypeScriptValueType) => {
  const [only, other] = nonNullMembers(value);
  return only?.kind === "limited" && !other ? only.limits : undefined;
};

/** Columns may share a brand when their bases differ only by `nonFinite`. */
const compatibleBases = (a: TypeScriptNonNullValueType, b: TypeScriptNonNullValueType) =>
  sameBase(withoutNonFinite(a), withoutNonFinite(b));

const issue = (code: string, message: string, ...columns: ColumnIdentity[]) =>
  new CodegenError({
    code,
    diagnostics: [
      {
        code,
        message,
        severity: "error",
        subjects: columns.map((identity) => ({ identity, kind: "column" })),
      },
    ],
    message,
  });

interface Node {
  column: TypeScriptColumn;
  parents: string[];
  primary: boolean;
}

// Condense mutually referencing columns into components. Parents precede
// dependents in the returned list, so each inherited identity is resolved once.
const components = (nodes: ReadonlyMap<string, Node>): string[][] => {
  const dependents = new Map<string, string[]>();
  for (const [child, node] of nodes) {
    for (const parent of node.parents) {
      const children = dependents.get(parent) ?? [];
      children.push(child);
      dependents.set(parent, children);
    }
  }
  const visited = new Set<string>();
  const order: string[] = [];
  for (const start of nodes.keys()) {
    const stack = [{ finish: false, key: start }];
    while (stack.length) {
      const { finish, key } = stack.pop()!;
      if (finish) {
        order.push(key);
        continue;
      }
      if (visited.has(key)) {
        continue;
      }
      visited.add(key);
      stack.push({ finish: true, key });
      for (const child of dependents.get(key) ?? []) {
        stack.push({ finish: false, key: child });
      }
    }
  }
  visited.clear();
  const groups: string[][] = [];
  for (const start of order.reverse()) {
    if (visited.has(start)) {
      continue;
    }
    const group = [];
    const pending = [start];
    while (pending.length) {
      const key = pending.pop()!;
      if (visited.has(key)) {
        continue;
      }
      visited.add(key);
      group.push(key);
      for (const parent of nodes.get(key)!.parents) {
        pending.push(parent);
      }
    }
    groups.push(group);
  }
  return groups;
};

export const applyTypeScriptBrands = (
  semantic: SemanticDatabaseSchema,
  schema: TypeScriptApplicationSchema,
  profile: ResolvedTypeScriptProfile,
): Effect.Effect<TypeScriptApplicationSchema, CodegenError> =>
  Effect.gen(function* () {
    if (!profile.branding.enabled) {
      return schema;
    }
    const nodes = new Map<string, Node>();
    for (const table of schema.relations) {
      if (table.status !== "mapped") {
        continue;
      }
      for (const column of table.columns) {
        nodes.set(keyOf(column.identity), { column, parents: [], primary: false });
      }
    }
    const relations = new Set(semantic.relations.map(({ identity }) => tableKey(identity)));
    for (const table of semantic.relations) {
      if (table.status !== "resolved" || table.kind !== "table") {
        continue;
      }
      for (const key of table.keys) {
        if (key.kind === "primary" && key.columns.length === 1) {
          const node = nodes.get(keyOf({ key: key.columns[0]!, table: table.identity }));
          if (node) {
            node.primary = true;
          }
        }
      }
      for (const fk of table.foreignKeys) {
        // A resolved target that is not a relation is an external table: it passes on no brand.
        if (
          fk.columns.length !== 1 ||
          (fk.target.status === "resolved" && !relations.has(tableKey(fk.target.table)))
        ) {
          continue;
        }
        const identity = { key: fk.columns[0]!, table: table.identity };
        const node = nodes.get(keyOf(identity));
        if (profile.columnBranding(identity) === false) {
          continue;
        }
        if (!node || fk.target.status !== "resolved" || fk.target.columns.length !== 1) {
          return yield* issue(
            "typescript-unresolved-brand-target",
            "Resolve the single-column foreign key before mapping its brand.",
            identity,
          );
        }
        const target = { key: fk.target.columns[0]!, table: fk.target.table };
        if (!nodes.has(keyOf(target))) {
          return yield* issue(
            "typescript-unresolved-brand-target",
            "The referenced column is missing from the mapped schema.",
            identity,
            target,
          );
        }
        node.parents.push(keyOf(target));
      }
    }

    const definitions = new Map<string, TypeScriptNamedType>();
    const operations = new Map<string, TypeScriptNonNullValueType>();
    const branded = new Map<string, TypeScriptColumn>();
    const resolved = new Map<string, readonly [string, string]>();
    // Columns whose own policy names an identity, as opposed to inheriting it.
    const declared = new Map<string, string>();
    const namespace =
      profile.branding.namespace === undefined ? {} : { namespace: profile.branding.namespace };
    for (const group of components(nodes)) {
      const roots = new Map<string, string>();
      const automatic = new Map<string, string>();
      let cyclic = group.length > 1;
      for (const key of group) {
        const { column, parents, primary } = nodes.get(key)!;
        const override = profile.columnBranding(column.identity);
        if (override === false) {
          continue;
        }
        for (const parent of parents) {
          if (key === parent) {
            cyclic = true;
          }
          const root = resolved.get(parent);
          if (root) {
            roots.set(...root);
          }
        }
        if (typeof override === "object") {
          const id = createTypeScriptBrandIdentity({
            key: override.key,
            kind: "explicit",
            ...namespace,
          });
          roots.set(id, override.key);
          declared.set(key, id);
        } else if (primary || override === true) {
          const label =
            column.identity.table.name +
            column.propertyName.charAt(0).toUpperCase() +
            column.propertyName.slice(1);
          const id = createTypeScriptBrandIdentity({
            column: column.identity,
            kind: "column",
            ...namespace,
          });
          automatic.set(id, label);
          declared.set(key, id);
        }
      }
      const candidates = roots.size ? roots : automatic;
      if (cyclic && !roots.size && candidates.size !== 1) {
        return yield* issue(
          "typescript-brand-cycle",
          "No unambiguous identity root in foreign-key cycle. Set a shared explicit brand key or disable branding for a column.",
          ...group.map((key) => nodes.get(key)!.column.identity),
        );
      }
      if (candidates.size > 1) {
        return yield* issue(
          "typescript-conflicting-brands",
          "Foreign keys or overrides resolve to different identities. Use a consistent explicit brand key.",
          nodes.get(group[0]!)!.column.identity,
        );
      }
      const root = candidates.entries().next().value;
      if (root) {
        for (const key of group) {
          resolved.set(key, root);
        }
      }
    }

    // The named type takes the base of the column defining the brand: one that declares its
    // identity, preferably without referencing another column. Those come first.
    const rank = (key: string) => {
      if (declared.get(key) !== resolved.get(key)![0]) {
        return 2;
      }
      return nodes.get(key)!.parents.length ? 1 : 0;
    };
    for (const key of [...resolved.keys()].sort(
      (a, b) => rank(a) - rank(b) || compareCodePoints(a, b),
    )) {
      const [id, name] = resolved.get(key)!;
      const { column } = nodes.get(key)!;
      const select = baseOf(column.select);
      if (!select) {
        return yield* issue(
          "typescript-empty-brand",
          "A branded key needs a non-null representation.",
          column.identity,
        );
      }
      const definition = definitions.get(id)?.value;
      const namedBase = definition?.kind === "brand" ? definition.base : select;
      if (!compatibleBases(namedBase, select)) {
        return yield* issue(
          "typescript-incompatible-brand",
          "Columns sharing a brand need compatible non-null select types. Align their mapping overrides.",
          column.identity,
        );
      }
      definitions.set(id, { id, name, value: { base: namedBase, identity: id, kind: "brand" } });
      const apply = (
        value: TypeScriptValueType,
        base: TypeScriptNonNullValueType,
      ): TypeScriptValueType => {
        // A base with other `nonFinite` values stays inline, so that schemas stay exact.
        const brand = sameBase(base, namedBase)
          ? ({ id, kind: "named" } as const)
          : ({ base, identity: id, kind: "brand" } as const);
        const limits = limitsOf(value);
        const atom = limits ? ({ kind: "limited", limits, value: brand } as const) : brand;
        return value.kind === "union" && value.members.some((member) => member.kind === "null")
          ? { kind: "union", members: [atom, { kind: "null" }] }
          : atom;
      };
      const result = { ...column, select: apply(column.select, select) };
      for (const op of ["insert", "update"] as const) {
        const write = column[op];
        if (!write.allowed) {
          continue;
        }
        const base = baseOf(write.value);
        if (!base) {
          continue;
        }
        const opKey = JSON.stringify([id, op]);
        const previous = operations.get(opKey);
        if (previous && !compatibleBases(base, previous)) {
          return yield* issue(
            "typescript-incompatible-brand",
            `Columns sharing a brand need compatible ${op} types. Align their mapping overrides.`,
            column.identity,
          );
        }
        operations.set(opKey, base);
        const value = apply(write.value, base);
        if (op === "insert" && column.insert.allowed) {
          result.insert = { ...column.insert, value };
        }
        if (op === "update" && column.update.allowed) {
          result.update = { ...column.update, value };
        }
      }
      branded.set(key, result);
    }
    return {
      ...schema,
      namedTypes: [...definitions.keys()]
        .sort(compareCodePoints)
        .map((key) => definitions.get(key)!),
      relations: schema.relations.map((relation) =>
        relation.status === "mapped"
          ? {
              ...relation,
              columns: relation.columns.map((c) => branded.get(keyOf(c.identity)) ?? c),
            }
          : relation,
      ),
    };
  });
