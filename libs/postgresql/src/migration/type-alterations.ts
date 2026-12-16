// The changes of a kept type (ADR 0057 Decisions 6.2 and 6.4): what PostgreSQL makes in place is
// written with its `ALTER TYPE` form, the rest is `UnsupportedTypeChange` naming the type and the
// property. Enum changes are `enum-changes.ts`'s.
import { Effect } from "effect";

import type { EncodeError } from "@uncutsql/codec";
import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseSchema,
  DatabaseTable,
  DatabaseType,
  MigrationProcedure,
  SchemaValue,
  TableAlteration,
  TypeChangeAnswer,
} from "@uncutsql/core";

import type { AlterTypeAction, AlterTypeSet } from "../codecs/create-type.ts";
import { typeContains } from "../model/alter-types.ts";
import { baseStatement } from "../model/base-types.ts";
import { collateKind } from "../model/constraints.ts";
import { relationIdentity } from "../model/identity.ts";
import { ofTypeOf } from "../model/typed-tables.ts";
import type { TypeAttribute } from "../model/types.ts";
import { attributesOf, attributeSyntax, ownerKey, ownerOf } from "../model/types.ts";
import { label, resolvedIdentity, resolvedTableKey } from "./names.ts";
import type { MigrationDiagnostic, MigrationOperation } from "./plan.ts";

type Altered = Extract<MigrationProcedure, { readonly _tag: "AlterType" | "RenameType" }>;

/** The operations that change the kept types of a migration. */
export interface TypeAlterations {
  /** After the types are created: attributes, owner, `SET (…)` and the completion of a shell. */
  readonly alter: readonly MigrationOperation[];
  readonly diagnostics: readonly MigrationDiagnostic[];
  /** Before the types are created: the rename and the move to another schema. */
  readonly rename: readonly MigrationOperation[];
}

/** The base type properties that `ALTER TYPE … SET ( … )` accepts, with the key of the model. */
const settable = [
  ["analyze", "analyze"],
  ["receive", "receive"],
  ["send", "send"],
  ["subscript", "subscript"],
  ["typmodIn", "typmod-in"],
  ["typmodOut", "typmod-out"],
] as const;

const storageKey = "postgresql:storage";

/** The property of a definition key, as `CREATE TYPE` names it: `postgresql:subtype-diff` is `SUBTYPE_DIFF`. */
const propertyOf = (key: string): string =>
  key.replace("postgresql:", "").replace("-", "_").toUpperCase();

const withoutOwner = (definition: DatabaseType["definition"]): DatabaseType["definition"] => {
  const { [ownerKey]: _owner, ...rest } = definition;
  return rest;
};

/** The first key of the definitions, in name order, whose value differs. */
const changedKey = (
  before: DatabaseType["definition"],
  after: DatabaseType["definition"],
  except: readonly string[] = [],
): string | undefined =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .toSorted()
    .find(
      (key) => !except.includes(key) && !schemaValueEqual(before[key] ?? null, after[key] ?? null),
    );

const equalAttribute = (left: TypeAttribute, right: TypeAttribute): boolean =>
  schemaValueEqual(left as unknown as SchemaValue, right as unknown as SchemaValue);

/** The alterations of one kept type: its operations, or the property PostgreSQL cannot change. */
const alterationOf = (
  procedure: Altered,
  schema: DatabaseSchema,
): Effect.Effect<
  {
    readonly alter: readonly MigrationOperation[];
    readonly refusal?: { readonly message: string; readonly property: string };
    readonly rename: readonly MigrationOperation[];
  },
  EncodeError
> =>
  Effect.gen(function* () {
    const { after, before } = procedure;
    const target = resolvedIdentity(after.identity);
    const refused = (property: string, reason = "") => ({
      alter: [],
      refusal: {
        message: `Type ${label(before.identity)} changes its ${property}${reason}, which PostgreSQL cannot change in place for ${before.kind} types; drop and create the type, or write the ALTER TYPE by hand`,
        property,
      },
      rename: [],
    });
    // A rename and a move run first, in the schema the type is in, then the type is the after one.
    const rename: MigrationOperation[] = [];
    const renamed = before.name !== after.name;
    const moved = resolvedIdentity(before.identity).schema !== target.schema;
    if ((renamed || moved) && before.kind === "range") {
      return refused(
        renamed ? "name" : "schema",
        " (its multirange type and constructors keep their names)",
      );
    }
    if (renamed) {
      rename.push({
        _tag: "RenameType",
        target: after.name,
        type: resolvedIdentity(before.identity),
      });
    }
    if (moved) {
      rename.push({
        _tag: "AlterType",
        statement: {
          _tag: "AlterTypeSetSchema",
          name: after.name,
          schema: resolvedIdentity(before.identity).schema,
          target: target.schema,
        },
      });
    }
    // `COMMENT ON TYPE` is not diffed for these types yet: refused rather than dropped.
    if (before.comment !== after.comment) {
      return refused("comment");
    }
    const alter: MigrationOperation[] = [];
    const completes = before.kind === "shell" && after.kind === "base";
    if (before.kind !== after.kind && !completes) {
      return refused("kind", ` from ${before.kind} to ${after.kind}`);
    }
    const [was, will] = [withoutOwner(before.definition), withoutOwner(after.definition)];
    if (completes) {
      alter.push({
        _tag: "CreateType",
        definition: yield* baseStatement(after, target),
      });
    } else if (after.kind === "composite") {
      const changes = yield* attributeActions(before, after, schema, procedure.attributeRenames);
      if ("refusal" in changes) {
        return { alter: [], refusal: changes.refusal, rename: [] };
      }
      // One `RENAME ATTRIBUTE` per statement, before the actions that name the attributes after it.
      alter.push(...changes.renames);
      if (changes.actions.length > 0) {
        alter.push({
          _tag: "AlterType",
          statement: { _tag: "AlterTypeAttributes", actions: changes.actions, ...target },
        });
      }
    } else if (after.kind === "base") {
      const properties: { -readonly [Key in keyof AlterTypeSet]?: AlterTypeSet[Key] } = {};
      const handled = [storageKey, ...settable.map(([, key]) => `postgresql:${key}`)];
      const key = changedKey(was, will, handled);
      if (key !== undefined) {
        return refused(propertyOf(key));
      }
      for (const [option, name] of settable) {
        const [old, next] = [was[`postgresql:${name}`], will[`postgresql:${name}`]];
        if (schemaValueEqual(old ?? null, next ?? null)) {
          continue;
        }
        const written = next as { readonly name: string; readonly schema: string } | undefined;
        properties[option] =
          written === undefined ? "NONE" : { name: written.name, schema: written.schema };
      }
      if (!schemaValueEqual(was[storageKey] ?? null, will[storageKey] ?? null)) {
        // PostgreSQL never goes back to PLAIN (`AlterType`: "cannot change type's storage to PLAIN").
        if (typeof will[storageKey] !== "string") {
          return refused("STORAGE", " back to PLAIN");
        }
        properties.storage = will[storageKey];
      }
      if (Object.keys(properties).length > 0) {
        alter.push({
          _tag: "AlterType",
          statement: { _tag: "AlterTypeSet", ...properties, ...target },
        });
      }
    } else {
      const key = changedKey(was, will);
      if (key !== undefined) {
        return refused(after.kind === "range" ? propertyOf(key) : "definition");
      }
    }
    // The owner a type no longer records is the running role again.
    if (ownerOf(before) !== ownerOf(after)) {
      alter.push({
        _tag: "OwnType",
        definition: { _tag: "AlterTypeOwner", role: ownerOf(after) ?? "CURRENT_USER", ...target },
      });
    }
    return { alter, rename };
  });

/**
 * `ADD`, `DROP` and `ALTER ATTRIBUTE` of a composite type, in one statement: attributes keep their
 * order, so a new one comes last and the kept ones stay in their order. A retyped attribute is
 * refused while a column holds the type (`find_composite_type_dependencies`); `CASCADE` carries
 * every action to the typed tables.
 */
const attributeActions = (
  before: DatabaseType,
  after: DatabaseType,
  schema: DatabaseSchema,
  renamed: ReadonlyMap<string, string> = new Map(),
): Effect.Effect<
  | {
      readonly actions: readonly AlterTypeAction[];
      readonly renames: readonly MigrationOperation[];
    }
  | { readonly refusal: { readonly message: string; readonly property: string } },
  EncodeError
> =>
  Effect.gen(function* () {
    // The reviewer's renames first: the rest reads the attributes under their new names.
    const was = attributesOf(before).map((item) => ({
      ...item,
      name: renamed.get(item.name) ?? item.name,
    }));
    const will = attributesOf(after);
    const name = label(before.identity);
    const refusal = (property: string, reason: string) => ({
      refusal: {
        message: `Type ${name} changes its ${property}${reason}, which PostgreSQL cannot change in place for composite types; drop and create the type, or write the ALTER TYPE by hand`,
        property,
      },
    });
    const kept = was.filter((old) => will.some((item) => item.name === old.name));
    const added = will.filter((item) => !was.some((old) => old.name === item.name));
    if (
      !schemaValueEqual(
        [...kept, ...added].map((item) => item.name),
        will.map((item) => item.name),
      )
    ) {
      return refusal("attribute order", " (PostgreSQL only appends attributes)");
    }
    // `schema` is the renamed before model: the type has its after key there.
    const key = resolvedTableKey(after.identity);
    const cascade = schema.tables.some((table) => {
      const of = ofTypeOf(table);
      return of !== undefined && tableKey(relationIdentity(of.schema, of.name)) === key;
    })
      ? ({ cascade: true } as const)
      : {};
    const types = new Map(
      (schema.types ?? []).map((item) => [resolvedTableKey(item.identity), item]),
    );
    const holder = schema.tables
      .flatMap((table) => table.columns.map((column) => ({ column, table })))
      .find(({ column }) => typeContains(types, column.dataType, key));
    const target = resolvedIdentity(after.identity);
    const renames = [...renamed].map(([attribute, to]): MigrationOperation => ({
      _tag: "AlterType",
      statement: { _tag: "AlterTypeRenameAttribute", attribute, target: to, ...target, ...cascade },
    }));
    const actions: AlterTypeAction[] = [];
    for (const old of was) {
      if (!will.some((item) => item.name === old.name)) {
        actions.push({ _tag: "DropAttribute", attribute: old.name, ...cascade });
      }
    }
    for (const item of will) {
      const old = was.find((candidate) => candidate.name === item.name);
      if (old === undefined || equalAttribute(old, item)) {
        continue;
      }
      if (holder !== undefined) {
        return refusal(
          `type of attribute ${item.name}`,
          ` while column ${label(holder.table.identity)}.${holder.column.name} uses the type`,
        );
      }
      const written = yield* attributeSyntax(after, item);
      actions.push({
        _tag: "AlterAttribute",
        attribute: item.name,
        type: written.type,
        ...(written.collation === undefined ? {} : { collation: written.collation }),
        ...(written.collationSchema === undefined
          ? {}
          : { collationSchema: written.collationSchema }),
        ...cascade,
      });
    }
    for (const item of added) {
      actions.push({
        _tag: "AddAttribute",
        attribute: yield* attributeSyntax(after, item),
        ...cascade,
      });
    }
    return { actions, renames };
  });

/**
 * A dropped attribute converts the columns that hold the type without a column change to guard or
 * to carry, so the answers that need one are refused: only `accept_loss` is written (ADR 0057
 * Decision 6.3).
 */
const droppedAttributeDiagnostics = (
  procedure: Altered,
  before: DatabaseSchema,
  typeChanges: readonly TypeChangeAnswer[],
): readonly MigrationDiagnostic[] => {
  if (procedure.after.kind !== "composite" || typeChanges.length === 0) {
    return [];
  }
  const renamed = procedure.attributeRenames;
  const kept = new Set(attributesOf(procedure.after).map((item) => item.name));
  const dropped = attributesOf(procedure.before).filter(
    (item) => !kept.has(renamed?.get(item.name) ?? item.name),
  );
  if (dropped.length === 0) {
    return [];
  }
  const key = resolvedTableKey(procedure.after.identity);
  const types = new Map(
    (before.types ?? []).map((item) => [resolvedTableKey(item.identity), item]),
  );
  return before.tables.flatMap((table) =>
    table.columns.flatMap((column): readonly MigrationDiagnostic[] => {
      const answer = typeChanges.find(
        (item) =>
          item.column === column.name &&
          resolvedTableKey(item.table) === resolvedTableKey(table.identity),
      );
      return answer !== undefined &&
        (answer.loss === "guard" || answer.migrate === true) &&
        typeContains(types, column.dataType, key)
        ? [
            {
              code: "UnsupportedTypeChange",
              column: column.name,
              message: `Dropping ${dropped.map((item) => item.name).join(", ")} of type ${label(procedure.before.identity)} converts column ${label(table.identity)}.${column.name}, and no guard or data migration can check or carry it; answer accept_loss`,
              table: resolvedIdentity(table.identity),
            },
          ]
        : [];
    }),
  );
};

/**
 * The operations of the `AlterType` and `RenameType` procedures: the ones sorted by type key, each
 * with the diagnostic of what PostgreSQL cannot change in place.
 */
export const typeAlterations = (
  procedures: readonly MigrationProcedure[],
  before: DatabaseSchema,
  typeChanges: readonly TypeChangeAnswer[] = [],
): Effect.Effect<TypeAlterations, EncodeError> =>
  Effect.gen(function* () {
    const alter: MigrationOperation[] = [];
    const rename: MigrationOperation[] = [];
    const diagnostics: MigrationDiagnostic[] = [];
    for (const procedure of procedures) {
      if (procedure._tag !== "AlterType" && procedure._tag !== "RenameType") {
        continue;
      }
      const result = yield* alterationOf(procedure, before);
      if (result.refusal !== undefined) {
        diagnostics.push({
          code: "UnsupportedTypeChange",
          message: result.refusal.message,
          table: resolvedIdentity(procedure.before.identity),
        });
      }
      diagnostics.push(...droppedAttributeDiagnostics(procedure, before, typeChanges));
      alter.push(...result.alter);
      rename.push(...result.rename);
    }
    return { alter, diagnostics, rename };
  });

const isCollate = ({ kind }: Constraint): boolean => kind === collateKind;

const ownConstraints = (column: DatabaseColumn): readonly Constraint[] =>
  column.constraints.filter((item) => !isCollate(item));

/**
 * The models and procedures read without the columns that the type gives the typed tables of a
 * composite type whose attributes change: `ALTER TYPE … CASCADE` adds, drops and retypes them
 * (`ALTER TABLE` refuses it on a typed table), so the before table lacks the dropped attributes,
 * the after table lacks the added ones and a retyped column has its after type in both. What a
 * table declares itself (defaults, constraints) stays. A renamed composite type counts too: its
 * typed tables are OF the old name before and OF the new name after.
 */
export const withoutTypedColumns = (
  procedures: readonly MigrationProcedure[],
  before: DatabaseSchema,
  after: DatabaseSchema,
): {
  readonly after: DatabaseSchema;
  readonly before: DatabaseSchema;
  readonly procedures: readonly MigrationProcedure[];
} => {
  const changed = new Map<
    string,
    { readonly after: DatabaseType; readonly before: DatabaseType }
  >();
  for (const procedure of procedures) {
    if (
      (procedure._tag === "AlterType" || procedure._tag === "RenameType") &&
      procedure.after.kind === "composite"
    ) {
      changed.set(tableKey(procedure.before.identity), procedure);
      changed.set(tableKey(procedure.after.identity), procedure);
    }
  }
  if (changed.size === 0) {
    return { after, before, procedures };
  }
  /** The attribute columns that the type gives, by table key; none when the table is not affected. */
  const affected = (table: DatabaseTable, other: DatabaseTable | undefined) => {
    const of = ofTypeOf(table);
    const key = of === undefined ? undefined : tableKey({ name: of.name, schema: of.schema });
    const type = key === undefined ? undefined : changed.get(key);
    const otherOf = other === undefined ? undefined : ofTypeOf(other);
    const otherKey =
      otherOf === undefined ? undefined : tableKey({ name: otherOf.name, schema: otherOf.schema });
    const paired =
      other === undefined ||
      (of !== undefined && schemaValueEqual(otherOf ?? null, of)) ||
      (type !== undefined &&
        otherKey !== undefined &&
        changed.get(otherKey) === type &&
        key !== otherKey);
    if (type === undefined || !paired) {
      return undefined;
    }
    const [was, will] = [attributesOf(type.before), attributesOf(type.after)];
    return {
      added: new Set(
        will.filter((item) => !was.some((old) => old.name === item.name)).map((item) => item.name),
      ),
      attributes: new Set([...was, ...will].map((item) => item.name)),
      removed: new Set(
        was.filter((old) => !will.some((item) => item.name === old.name)).map((old) => old.name),
      ),
    };
  };
  const keys = new Map(before.tables.map((table) => [tableKey(table.identity), table]));
  const sides = new Map(after.tables.map((table) => [tableKey(table.identity), table]));
  /** `table` as the before (`gone`) or after (`added`) side sees it, its retyped columns as in `other`. */
  const strip = (table: DatabaseTable, side: "after" | "before", other?: DatabaseTable) => {
    const found = affected(table, other ?? table);
    if (found === undefined) {
      return table;
    }
    const hidden = side === "before" ? found.removed : found.added;
    const given = new Map((other?.columns ?? []).map((column) => [column.name, column]));
    return {
      ...table,
      columns: table.columns
        .filter((column) => !hidden.has(column.name))
        .map((column) => {
          const next = side === "before" ? given.get(column.name) : undefined;
          return next === undefined || !found.attributes.has(column.name)
            ? column
            : {
                ...column,
                constraints: [...next.constraints.filter(isCollate), ...ownConstraints(column)],
                dataType: next.dataType,
              };
        }),
    };
  };
  const pairs = (table: DatabaseTable) => ({
    after: sides.get(tableKey(table.identity)),
    before: keys.get(tableKey(table.identity)),
  });
  const strippedBefore = before.tables.map((table) => {
    const { after: next } = pairs(table);
    return next === undefined ? table : strip(table, "before", next);
  });
  const strippedAfter = after.tables.map((table) => {
    const { before: old } = pairs(table);
    return old === undefined ? table : strip(table, "after", old);
  });
  const result = procedures.map((procedure): MigrationProcedure => {
    if (procedure._tag !== "AlterTable" && procedure._tag !== "RenameTable") {
      return procedure;
    }
    const found = affected(procedure.after, procedure.before);
    if (found === undefined) {
      return procedure;
    }
    return {
      ...procedure,
      after: strip(procedure.after, "after", procedure.before),
      before: strip(procedure.before, "before", procedure.after),
      changes: procedure.changes.flatMap((change): readonly TableAlteration[] => {
        switch (change._tag) {
          case "ColumnAdded":
          case "ColumnRemoved":
            return found.attributes.has(change.column.name) ? [] : [change];
          case "ColumnOrderChanged":
            return [];
          // The type's `RENAME ATTRIBUTE … CASCADE` renames the column (`ALTER TABLE` refuses it).
          case "ColumnRenamed":
            return found.attributes.has(change.before.name) ? [] : [change];
          case "ColumnChanged": {
            if (!found.attributes.has(change.after.name)) {
              return [change];
            }
            if (
              schemaValueEqual(
                ownConstraints(change.before) as unknown as SchemaValue,
                ownConstraints(change.after) as unknown as SchemaValue,
              )
            ) {
              return [];
            }
            const old = {
              ...change.before,
              constraints: [
                ...change.after.constraints.filter(isCollate),
                ...ownConstraints(change.before),
              ],
              dataType: change.after.dataType,
            };
            return [{ ...change, before: old, fields: ["constraints"] }];
          }
          default:
            return [change];
        }
      }),
    };
  });
  return {
    after: { ...after, tables: strippedAfter },
    before: { ...before, tables: strippedBefore },
    procedures: result,
  };
};
