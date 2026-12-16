// What enum renames and added values mean for the rest of a plan (ADR 0028 Decision 4).
import { Effect } from "effect";

import { functionKey, schemaValueEqual, tableKey } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseEnum,
  DatabaseFunction,
  DatabaseSchema,
  MigratedSubject,
  MigrationProcedure,
  TableIdentity,
} from "@uncutsql/core";
import { escapeRegExp } from "@uncutsql/core/utils";

import { isEnumDataType } from "../model/data-type.ts";
import { mapEnumLiterals } from "../model/enum-literals.ts";
import type { EnumLiteralOwner } from "../model/enum-literals.ts";
import type { EnumRenameMaps, TypeTarget } from "../model/enum-renames.ts";
import { functionText } from "../model/labels.ts";
import { isMaterialized } from "../model/views.ts";
import { physicalConstraints } from "./canonical.ts";
import { resolvedIdentity, resolvedTableKey } from "./names.ts";
import type { MigrationDiagnostic, MigrationOperation, MigrationPlanError } from "./plan.ts";

/** The enum type and value renames of a migration. */
export const enumRenames = (
  procedures: readonly MigrationProcedure[],
): Required<EnumRenameMaps> => {
  const enums = new Map<string, string>();
  const moves = new Map<string, TypeTarget>();
  const values = new Map<string, ReadonlyMap<string, string>>();
  for (const procedure of procedures) {
    // PostgreSQL follows the rename of a composite type into every column and typed table.
    if (procedure._tag === "RenameType" || procedure._tag === "RenameDomain") {
      const { name, schema } = resolvedIdentity(procedure.after.identity);
      moves.set(resolvedTableKey(procedure.before.identity), { name, schema });
    }
    if (procedure._tag !== "AlterEnum" && procedure._tag !== "RenameEnum") {
      continue;
    }
    const key = resolvedTableKey(procedure.before.identity);
    if (procedure.before.name !== procedure.after.name) {
      enums.set(key, procedure.after.name);
    }
    const labels = procedure.values.filter((value) => value.before !== value.after);
    if (labels.length) {
      values.set(key, new Map(labels.map((value) => [value.before, value.after])));
    }
  }
  return { enums, moves, values };
};

/** An enum that a migration rebuilds under a new type (ADR 0047 Decision 4). */
export interface RebuiltEnum {
  readonly after: DatabaseEnum;
  readonly before: DatabaseEnum;
}

/** The kept enums with a removed label answered `migrate`, by `resolvedTableKey` of the old one. */
export const rebuiltEnums = (
  procedures: readonly MigrationProcedure[],
  migrated: readonly MigratedSubject[],
): ReadonlyMap<string, RebuiltEnum> => {
  const subjects = new Set(
    migrated.flatMap((subject) => ("enum" in subject ? [resolvedTableKey(subject.enum)] : [])),
  );
  return new Map(
    procedures.flatMap((procedure) => {
      if (procedure._tag !== "AlterEnum" && procedure._tag !== "RenameEnum") {
        return [];
      }
      const key = resolvedTableKey(procedure.before.identity);
      return subjects.has(key) ? [[key, procedure] as const] : [];
    }),
  );
};

/** The `resolvedTableKey` of the enum that a column type is, or is an array of. */
export const enumKeyOf = (type: object): string | undefined =>
  isEnumDataType(type) ? resolvedTableKey(type) : undefined;

/** Whether a model value names one of the enums, as a column type, cast or signature. */
export const usesEnum = (node: unknown, keys: ReadonlySet<string>): boolean => {
  if (keys.size === 0 || typeof node !== "object" || node === null) {
    return false;
  }
  return !Array.isArray(node) && isEnumDataType(node)
    ? keys.has(resolvedTableKey(node))
    : Object.values(node).some((item) => usesEnum(item, keys));
};

/**
 * Whether a function body mentions a type name. Bodies are text, so this matches the word, and a
 * column of the same name counts too.
 */
export const bodyNames = (fn: DatabaseFunction, names: readonly string[]): boolean => {
  const body = fn.definition["body"];
  return (
    typeof body === "string" &&
    names.some((name) =>
      new RegExp(`(?<![\\p{L}\\p{N}_$])${escapeRegExp(name)}(?![\\p{L}\\p{N}_$])`, "iu").test(body),
    )
  );
};

/**
 * `UnsatisfiableOrder` for each default and CHECK constraint of a kept table that uses a label the
 * rebuilt type no longer has. `before` is the model with the renames carried.
 */
export const removedLabelDiagnostics = (
  before: DatabaseSchema,
  rebuilt: ReadonlyMap<string, RebuiltEnum>,
  kept: (table: TableIdentity, column: string | undefined) => boolean,
): readonly MigrationDiagnostic[] => {
  const labels = new Map(
    [...rebuilt.values()].map(({ after }) => [resolvedTableKey(after.identity), after.values]),
  );
  const found = new Map<string, MigrationDiagnostic>();
  mapEnumLiterals(before, (value, type, { column, identity, place, source }) => {
    const after = labels.get(resolvedTableKey(type));
    const { kind } = source as Partial<Constraint>;
    if (
      after !== undefined &&
      !after.includes(value) &&
      (kind === "Default" || kind === "Check") &&
      kept(identity, column)
    ) {
      const message = `Cannot rebuild ${type.schema}.${type.name}: ${place} uses the removed value '${value.replaceAll("'", "''")}'; change it in a separate migration`;
      found.set(message, {
        code: "UnsatisfiableOrder",
        ...(column === undefined ? {} : { column }),
        message,
        table: identity,
      });
    }
    return value;
  });
  return [...found.values()];
};

/**
 * The function and view procedures of a migration that renames enums or labels, compared again
 * with `before` as renamed. Core pairs functions by signature, so a renamed type shows as a removal
 * and an addition. An object equal modulo the renames is unchanged.
 */
export const carriedProcedures = (
  procedures: readonly MigrationProcedure[],
  before: DatabaseSchema,
  after: DatabaseSchema,
): readonly MigrationProcedure[] => {
  const result = procedures.filter(
    (procedure) =>
      !["CreateFunction", "DropFunction", "ReplaceFunction", "ReplaceView"].includes(
        procedure._tag,
      ),
  );
  const oldFunctions = new Map((before.functions ?? []).map((fn) => [functionKey(fn), fn]));
  const newKeys = new Set((after.functions ?? []).map(functionKey));
  for (const [key, fn] of oldFunctions) {
    if (!newKeys.has(key)) {
      result.push({ _tag: "DropFunction", function: fn });
    }
  }
  for (const fn of after.functions ?? []) {
    const old = oldFunctions.get(functionKey(fn));
    if (old === undefined) {
      result.push({ _tag: "CreateFunction", function: fn });
    } else if (!schemaValueEqual(old.definition, fn.definition)) {
      result.push({ _tag: "ReplaceFunction", after: fn, before: old });
    }
  }
  const oldViews = new Map((before.views ?? []).map((view) => [tableKey(view.identity), view]));
  for (const view of after.views ?? []) {
    const old = oldViews.get(tableKey(view.identity));
    if (
      old !== undefined &&
      (!schemaValueEqual(old.columns ?? null, view.columns ?? null) ||
        !schemaValueEqual(old.query, view.query) ||
        !schemaValueEqual(old.options ?? {}, view.options ?? {}))
    ) {
      result.push({ _tag: "ReplaceView", after: view, before: old });
    }
  }
  return result;
};

const sameTable = (left: { name: string; schema?: string }, right: TableIdentity): boolean =>
  resolvedTableKey(left) === resolvedTableKey(right);

/** The object that holds a literal, as the message names it, when the plan writes it. */
const writtenObject = (
  { column, identity, source }: EnumLiteralOwner,
  after: DatabaseSchema,
  operations: readonly MigrationOperation[],
  functions: ReadonlySet<string>,
): string | undefined => {
  const name = `${identity.schema}.${identity.name}`;
  if ((after.views ?? []).includes(source as never)) {
    const view = source as NonNullable<DatabaseSchema["views"]>[number];
    return operations.some(
      (item) => item._tag === "CreateView" && sameTable(item.definition, identity),
    )
      ? `${isMaterialized(view) ? "materialized view" : "view"} ${name}`
      : undefined;
  }
  if ((after.triggers ?? []).includes(source as never)) {
    const trigger = (source as NonNullable<DatabaseSchema["triggers"]>[number]).name;
    return operations.some(
      (item) =>
        item._tag === "CreateTrigger" &&
        item.definition.name === trigger &&
        sameTable({ ...item.definition, name: item.definition.table }, identity),
    )
      ? `WHEN condition of trigger ${trigger} on ${name}`
      : undefined;
  }
  if ((after.functions ?? []).includes(source as never)) {
    const fn = source as NonNullable<DatabaseSchema["functions"]>[number];
    return functions.has(functionKey(fn))
      ? `argument default of function ${functionText(fn)}`
      : undefined;
  }
  const kind = (source as Partial<Constraint>).kind;
  if (kind === undefined) {
    return operations.some(
      (item) => item._tag === "CreateIndex" && sameTable(item.definition, identity),
    )
      ? `index ${name}`
      : undefined;
  }
  const constraint = String((source as Constraint).properties["name"]);
  const written = operations.some((item) => {
    if (item._tag === "CreateTable") {
      return sameTable(item.definition, identity);
    }
    if (item._tag !== "AlterTable" || !sameTable(item.table, identity)) {
      return false;
    }
    const { action } = item;
    switch (action._tag) {
      case "AddColumn":
        return kind === "Check"
          ? action.column.constraints.some(
              (entry) => entry._tag === "Check" && entry.name === constraint,
            )
          : action.column.name === column;
      case "SetDefault":
        return kind === "Default" && action.column === column;
      case "SetExpression":
        return kind === "Generated" && action.column === column;
      case "AddConstraint":
        return (
          kind === "Check" &&
          action.constraint._tag === "Check" &&
          action.constraint.name === constraint
        );
      default:
        return false;
    }
  });
  if (!written) {
    return undefined;
  }
  return kind === "Check"
    ? `CHECK constraint ${constraint} of ${name}`
    : `${kind === "Default" ? "default" : "generation expression"} of ${name}.${column}`;
};

/**
 * `NewEnumValueUsed` for each object the plan writes whose literals resolve to a label that the
 * plan adds with `ADD VALUE`: PostgreSQL refuses the label until the transaction commits.
 * `functions` holds the keys of the functions the plan writes. Function bodies are not read.
 * `operations` are those of the transaction: a step after `COMMIT` may use the label (ADR 0030).
 */
export const newValueDiagnostics = (
  after: DatabaseSchema,
  operations: readonly MigrationOperation[],
  functions: ReadonlySet<string>,
): Effect.Effect<readonly MigrationDiagnostic[], MigrationPlanError> =>
  Effect.gen(function* () {
    const added = new Map<string, Set<string>>();
    for (const operation of operations) {
      if (operation._tag === "AddValue") {
        const key = resolvedTableKey(operation.definition);
        added.set(key, (added.get(key) ?? new Set()).add(operation.definition.label));
      }
    }
    if (added.size === 0) {
      return [];
    }
    // CHECK constraints under their resolved names, as the operations name them.
    const tables = yield* Effect.forEach(after.tables, (table) =>
      Effect.map(physicalConstraints(table, after), (constraints) => ({
        ...table,
        columns: table.columns.map((column) => ({
          ...column,
          constraints: column.constraints.filter(
            (item) => item.kind === "Default" || item.kind === "Generated",
          ),
        })),
        constraints: constraints.filter((item) => item.kind === "Check"),
      })),
    );
    const model = { ...after, tables };
    const found = new Map<string, MigrationDiagnostic>();
    const refuse = (
      value: string,
      type: { readonly name: string; readonly schema?: string },
      object: string,
      table: TableIdentity,
      column: string | undefined,
    ) => {
      const message = `value '${value.replaceAll("'", "''")}' added to ${type.schema}.${type.name} cannot be used in the same migration (${object}): PostgreSQL requires the new value to be committed first. Generate and apply a migration that adds the value, then a second one that uses it`;
      found.set(message, {
        code: "NewEnumValueUsed",
        ...(column === undefined ? {} : { column }),
        message,
        table,
      });
    };
    // A column retyped to a grown enum: its rows may hold an added label.
    for (const operation of operations) {
      if (operation._tag === "AlterTable" && operation.action._tag === "AlterColumnType") {
        const { column, type, using } = operation.action;
        const labels = using === undefined ? undefined : added.get(resolvedTableKey(type));
        const name = `${operation.table.schema}.${operation.table.name}.${column}`;
        for (const value of labels ?? []) {
          refuse(value, type, `type change of ${name}`, operation.table, column);
        }
      }
    }
    mapEnumLiterals(model, (value, type, owner) => {
      if (added.get(resolvedTableKey(type))?.has(value)) {
        const object = writtenObject(owner, model, operations, functions);
        if (object !== undefined) {
          refuse(value, type, object, owner.identity, owner.column);
        }
      }
      return value;
    });
    return [...found.values()];
  });
