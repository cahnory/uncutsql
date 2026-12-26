import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Constraint, DatabaseSchema, DatabaseTable, TableIdentity } from "@uncutsql/core";
import { tableKey } from "@uncutsql/core";

import type { CheckElement } from "./codecs/create-table/types.ts";
import { grammar } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import { constraintNames } from "./model/constraint-names.ts";
import { checkModel } from "./model/constraints.ts";
import { relationLabel } from "./model/identity.ts";

/*
 * MYF-11 internal slice: restore `Check` expressions into a model from raw catalog definition
 * text (INFORMATION_SCHEMA.CHECK_CLAUSE). The envelope is the raw expression text plus an
 * explicit catalog kind in a dedicated `checks` collection; full `CHECK (…)` element text is a
 * different interface and is refused, never heuristically accepted. Internal relative-path
 * module only: no package export, no capability claim, no MYF-11/MYF-03 closure.
 *
 * Identity is exact (`tableKey`, no folding): a definition restores the model check whose live
 * name and table identity match it exactly, and unknown table/check records are ignored, even
 * malformed ones. Any missing, duplicate, wrong-kind, null-text or unparseable definition
 * refuses the WHOLE table (omitted from the result), while other tables continue and every
 * refusal is collected in model/`constraintNames` order. The input model is never mutated, and
 * restoring an already-restored model from the same definitions is idempotent.
 */

/** One raw catalog definition of a constraint, as read from the catalog. */
export interface DefinitionSource {
  /** The catalog kind; only `"check"` restores a `Check`. */
  readonly kind: string;
  /** The constraint's live name, declared or derived (`<table>_chk_<n>`). */
  readonly name: string;
  readonly table: TableIdentity;
  /** The raw expression text; `null` when the catalog read no text. */
  readonly text: string | null;
  /** The catalog unit the definition was read from, copied to any refusal. */
  readonly unit?: string;
}

/** The definitions read from the catalog, by collection. */
export interface ExtractDefinitions {
  readonly checks?: readonly DefinitionSource[];
}

/** A definition that could not restore its model check. */
export interface DefinitionRefusal {
  readonly category: "unsupported";
  readonly detail: string;
  readonly kind: "check constraint";
  /** `relationLabel(table)` + `"."` + the constraint's live name. */
  readonly name: string;
  /** The source's unit when one was read; never fabricated for a missing definition. */
  readonly unit?: string;
}

/** The model with the restorable definitions merged back, and every refusal. */
export interface RestoredDefinitions {
  readonly model: DatabaseSchema;
  readonly refusals: readonly DefinitionRefusal[];
}

/** One complete raw expression, with trivia; anything else (empty, trailing, `CHECK (…)`,
 * introducers, malformed text) fails the decode. */
const expressionDocument = document(grammar.expression, trivia);

/** The exact identity key of one definition source or model check. */
const sourceKey = (table: TableIdentity, name: string): string =>
  JSON.stringify([tableKey(table), name]);

/**
 * Indexes the read definitions by exact identity. Records too malformed to key are unknown
 * records and are ignored.
 */
const indexSources = (
  sources: readonly DefinitionSource[],
): ReadonlyMap<string, readonly DefinitionSource[]> => {
  const index = new Map<string, DefinitionSource[]>();
  for (const source of sources) {
    let key: string;
    try {
      key = sourceKey(source.table, source.name);
    } catch {
      continue;
    }
    const existing = index.get(key);
    if (existing === undefined) {
      index.set(key, [source]);
    } else {
      existing.push(source);
    }
  }
  return index;
};

/** The outcome of one table: its restored copy (unused when refused) and its refusals. */
interface TableRestoration {
  readonly refusals: DefinitionRefusal[];
  readonly table: DatabaseTable;
}

/** Restores one table's checks; any refusal omits the whole table, decided by the caller. */
const restoreTable = (
  table: DatabaseTable,
  index: ReadonlyMap<string, readonly DefinitionSource[]>,
): Effect.Effect<TableRestoration> =>
  Effect.gen(function* () {
    const refusals: DefinitionRefusal[] = [];
    const replacements = new Map<Constraint, Constraint>();
    const label = relationLabel(table.identity);
    for (const named of constraintNames(table)) {
      if (named.kind !== "Check") {
        continue;
      }
      const refuse = (detail: string, source?: DefinitionSource): void => {
        refusals.push({
          category: "unsupported",
          detail,
          kind: "check constraint",
          name: `${label}.${named.name}`,
          ...(source?.unit === undefined ? {} : { unit: source.unit }),
        });
      };
      const matches = index.get(sourceKey(table.identity, named.name)) ?? [];
      if (matches.length === 0) {
        refuse("no definition was read");
        continue;
      }
      if (matches.length > 1) {
        refuse("multiple definitions were read", matches[0]);
        continue;
      }
      const source = matches[0]!;
      if (source.kind !== "check") {
        refuse(`expected check definition, found ${source.kind}`, source);
        continue;
      }
      if (typeof source.text !== "string") {
        refuse("no text was read", source);
        continue;
      }
      const parsed = yield* Effect.result(expressionDocument.decode(source.text));
      if (Result.isFailure(parsed)) {
        refuse(`definition text is not one complete expression: ${parsed.failure.message}`, source);
        continue;
      }
      // grammar.expression cannot yield a Check tag: the CheckElement is constructed here, and
      // only the modeled expression merges into the original constraint's properties, so
      // location, name absence, comments and other fields are preserved.
      const original = named.constraint;
      const declared =
        typeof original.properties["name"] === "string" ? original.properties["name"] : undefined;
      const element: CheckElement = {
        _tag: "Check",
        ...(declared === undefined ? {} : { constraint: declared }),
        expression: parsed.success,
      };
      const modeled = checkModel(element);
      replacements.set(original, {
        ...original,
        properties: { ...original.properties, ...modeled.properties },
      });
    }
    if (refusals.length > 0 || replacements.size === 0) {
      return { refusals, table };
    }
    const restore = (item: Constraint): Constraint => replacements.get(item) ?? item;
    const columns = table.columns.map((column) =>
      column.constraints.some((item) => replacements.has(item))
        ? { ...column, constraints: column.constraints.map(restore) }
        : column,
    );
    return { refusals, table: { ...table, columns, constraints: table.constraints.map(restore) } };
  });

/**
 * Restores the modeled `Check` expressions from raw catalog definitions. Every model check
 * needs exactly one `"check"` source with parseable expression text; any failure refuses the
 * whole table, other tables continue, and unknown records are ignored. Neither the input model
 * nor the definitions are mutated; namespaces, views, foreign keys and unrelated fields are
 * preserved, and no dependent is calculated, normalized or written.
 */
export const restoreDefinitions = (
  model: DatabaseSchema,
  definitions: ExtractDefinitions,
): Effect.Effect<RestoredDefinitions> =>
  Effect.gen(function* () {
    const sources = Array.isArray(definitions.checks) ? definitions.checks : [];
    const index = indexSources(sources);
    const refusals: DefinitionRefusal[] = [];
    const kept: DatabaseTable[] = [];
    for (const table of model.tables) {
      const restoration = yield* restoreTable(table, index);
      refusals.push(...restoration.refusals);
      if (restoration.refusals.length === 0) {
        kept.push(restoration.table);
      }
    }
    return { model: { ...model, tables: kept }, refusals };
  });
