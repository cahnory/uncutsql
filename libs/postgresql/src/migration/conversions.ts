// Conversions in a migration (ADR 0073 Decisions 2.5 and 5.4 to 5.6). PostgreSQL changes only the
// owner of a conversion in place (`ALTER CONVERSION … OWNER TO`); any other difference is a drop and
// a create. A conversion is created after its function and schema and dropped before them. A
// conversion whose function this migration drops is recreated with it.

import { schemaValueEqual, tableKey } from "@uncutsql/core";
import type { DatabaseConversion, MigrationProcedure } from "@uncutsql/core";
import { isRecord } from "@uncutsql/core/utils";

import type { Statement } from "../codecs/schema.ts";
import { conversionFunction, conversionStatements } from "../model/conversions.ts";
import { ownerOption } from "../model/identity.ts";
import type { MigrationOperation } from "./plan.ts";

/** The definition without the owner: what a drop and a create changes. */
const rebuilt = (conversion: DatabaseConversion) => {
  const { [ownerOption]: _owner, ...rest } = conversion.definition;
  return rest;
};

const ownerOf = (conversion: DatabaseConversion): string | undefined => {
  const owner = isRecord(conversion.definition) ? conversion.definition[ownerOption] : undefined;
  return typeof owner === "string" ? owner : undefined;
};

/** What a migration does to the conversions. */
export interface ConversionOperations {
  /** Conversions the after model adds or changes, with their owner, in model order. */
  readonly creates: readonly MigrationOperation[];
  /** Conversions the before model removes or changes: dropped before their functions and schemas. */
  readonly drops: readonly MigrationOperation[];
}

/**
 * Groups the conversion procedures. `droppedFunctions` holds `[schema, name]` (as JSON) of the
 * functions the migration drops: a conversion that stays and runs one is dropped and created.
 */
export const conversionOperations = ({
  after,
  droppedFunctions,
  procedures,
}: {
  readonly after: readonly DatabaseConversion[];
  readonly droppedFunctions: ReadonlySet<string>;
  readonly procedures: readonly MigrationProcedure[];
}): ConversionOperations => {
  const written = conversionStatements(after);
  const statements: ReadonlyMap<string, readonly Statement[]> =
    "error" in written ? new Map() : written.byKey;
  const drops = new Map<string, MigrationOperation>();
  const creates = new Map<string, readonly MigrationOperation[]>();
  const drop = (conversion: DatabaseConversion) =>
    drops.set(tableKey(conversion.identity), {
      _tag: "DropConversion",
      name: conversion.name,
      schema: conversion.identity.schema!,
    });
  const create = (conversion: DatabaseConversion) =>
    creates.set(
      tableKey(conversion.identity),
      (statements.get(tableKey(conversion.identity)) ?? []).map((statement): MigrationOperation =>
        statement._tag === "CreateConversion"
          ? { _tag: "CreateConversion", definition: statement }
          : { _tag: "AlterConversion", statement: statement as never },
      ),
    );
  for (const procedure of procedures) {
    if (procedure._tag === "CreateConversion") {
      create(procedure.conversion);
    } else if (procedure._tag === "DropConversion") {
      drop(procedure.conversion);
    } else if (procedure._tag === "AlterConversion") {
      const { after: next, before } = procedure;
      const fn = conversionFunction(before);
      const recreated =
        !schemaValueEqual(rebuilt(before) as never, rebuilt(next) as never) ||
        (fn !== undefined && droppedFunctions.has(JSON.stringify([fn.schema, fn.name])));
      if (recreated) {
        drop(before);
        create(next);
      } else if (ownerOf(before) !== ownerOf(next)) {
        creates.set(tableKey(next.identity), [
          {
            _tag: "AlterConversion",
            statement: {
              _tag: "AlterConversionOwner",
              name: next.name,
              role: ownerOf(next) ?? "CURRENT_USER",
              schema: next.identity.schema!,
            },
          },
        ]);
      }
    }
  }
  // Conversions the diff leaves alone but whose function this migration drops.
  for (const item of after) {
    const key = tableKey(item.identity);
    const fn = conversionFunction(item);
    if (
      !drops.has(key) &&
      !creates.has(key) &&
      fn !== undefined &&
      droppedFunctions.has(JSON.stringify([fn.schema, fn.name]))
    ) {
      drop(item);
      create(item);
    }
  }
  return { creates: [...creates.values()].flat(), drops: [...drops.values()] };
};
