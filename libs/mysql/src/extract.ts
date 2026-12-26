import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { Constraint, DatabaseSchema, DatabaseTable, TableIdentity } from "@uncutsql/core";
import { tableKey } from "@uncutsql/core";

import type { CheckElement, GeneratedAttribute } from "./codecs/create-table/types.ts";
import { grammar } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import { constraintNames } from "./model/constraint-names.ts";
import { checkModel, columnAttributeModel } from "./model/constraints.ts";
import { relationLabel } from "./model/identity.ts";

/*
 * MYF-11 internal slice: restore `Check` and generated-column expressions into a model from raw
 * catalog definition text (INFORMATION_SCHEMA.CHECK_CLAUSE and GENERATION_EXPRESSION). The
 * envelope is the raw expression text plus an explicit catalog kind in dedicated `checks` and
 * `generated` collections; full `CHECK (…)` element text is a different interface and is
 * refused, never heuristically accepted. Internal relative-path module only: no package export,
 * no capability claim, no MYF-11/MYF-03 closure, no live-catalog compatibility claim.
 *
 * Identity is exact (`tableKey`, no folding): a definition restores the model check whose live
 * name and table identity match it exactly, or the generated column whose exact name and owning
 * table identity match, and unknown records are ignored, even malformed ones. The two
 * collections are indexed and matched in separate passes, so check and column names cannot
 * collide. Any missing, duplicate, wrong-kind, null-text or unparseable definition refuses the
 * WHOLE table (omitted from the result), while other tables continue and every refusal is
 * collected in model order: `constraintNames` order for checks, then column order for generated
 * expressions. The input model is never mutated, and restoring an already-restored model from
 * the same definitions is idempotent.
 */

/** One raw catalog definition, as read from the catalog. */
export interface DefinitionSource {
  /** The catalog kind: `"check"` restores a `Check`, `"generated"` a generated column. */
  readonly kind: string;
  /** The constraint's live name, or the owning column's exact name for a generated record. */
  readonly name: string;
  /** The owning table's exact identity. */
  readonly table: TableIdentity;
  /** The raw expression text; `null` when the catalog read no text. */
  readonly text: string | null;
  /** The catalog unit the definition was read from, copied to any refusal. */
  readonly unit?: string;
}

/** The definitions read from the catalog, by collection. */
export interface ExtractDefinitions {
  readonly checks?: readonly DefinitionSource[];
  readonly generated?: readonly DefinitionSource[];
}

/** A definition that could not restore its model check or generated column. */
export interface DefinitionRefusal {
  readonly category: "unsupported";
  readonly detail: string;
  /** `"check constraint"` for a check, `"generated column expression"` for a generated column. */
  readonly kind: string;
  /** `relationLabel(table)` + `"."` + the constraint's live name or the column's exact name. */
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

/** Restores one table's checks and generated columns; any refusal omits the whole table. */
const restoreTable = (
  table: DatabaseTable,
  checkIndex: ReadonlyMap<string, readonly DefinitionSource[]>,
  generatedIndex: ReadonlyMap<string, readonly DefinitionSource[]>,
): Effect.Effect<TableRestoration> =>
  Effect.gen(function* () {
    const refusals: DefinitionRefusal[] = [];
    const replacements = new Map<Constraint, Constraint>();
    const label = relationLabel(table.identity);
    // The check pass, in constraintNames order.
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
      const matches = checkIndex.get(sourceKey(table.identity, named.name)) ?? [];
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
      // grammar.expression cannot yield a Check tag: the CheckElement is constructed here.
      // PD-05: only the modeled expression merges into the original constraint's properties,
      // never the whole modeled properties, so location, name absence, comments and other
      // fields are preserved whatever checkModel returns.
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
        properties: { ...original.properties, expression: modeled.properties["expression"]! },
      });
    }
    // The generated pass, in column order over its own index so check and column names cannot
    // collide; its refusals append after the check refusals.
    for (const column of table.columns) {
      for (const original of column.constraints) {
        if (original.kind !== "Generated") {
          continue;
        }
        const refuse = (detail: string, source?: DefinitionSource): void => {
          refusals.push({
            category: "unsupported",
            detail,
            kind: "generated column expression",
            name: `${label}.${column.name}`,
            ...(source?.unit === undefined ? {} : { unit: source.unit }),
          });
        };
        const matches = generatedIndex.get(sourceKey(table.identity, column.name)) ?? [];
        if (matches.length === 0) {
          refuse("no definition was read");
          continue;
        }
        if (matches.length > 1) {
          refuse("multiple definitions were read", matches[0]);
          continue;
        }
        const source = matches[0]!;
        if (source.kind !== "generated") {
          refuse(`expected generated definition, found ${source.kind}`, source);
          continue;
        }
        if (typeof source.text !== "string") {
          refuse("no text was read", source);
          continue;
        }
        const parsed = yield* Effect.result(expressionDocument.decode(source.text));
        if (Result.isFailure(parsed)) {
          refuse(
            `definition text is not one complete expression: ${parsed.failure.message}`,
            source,
          );
          continue;
        }
        // The GeneratedAttribute carries the original storage; only the modeled expression
        // merges, so storage and every other original field are preserved whatever
        // columnAttributeModel returns.
        const attribute: GeneratedAttribute = {
          _tag: "Generated",
          expression: parsed.success,
          storage: original.properties["storage"] as "STORED" | "VIRTUAL",
        };
        const modeled = columnAttributeModel(attribute)!;
        replacements.set(original, {
          ...original,
          properties: { ...original.properties, expression: modeled.properties["expression"]! },
        });
      }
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
 * Restores the modeled `Check` and generated-column expressions from raw catalog definitions.
 * Every model check needs exactly one `"check"` source and every generated column exactly one
 * `"generated"` source, each with parseable expression text; any failure refuses the whole
 * table, other tables continue, and unknown records are ignored. Neither the input model nor
 * the definitions are mutated; namespaces, views, foreign keys and unrelated fields are
 * preserved, and no dependent is calculated, normalized or written.
 */
export const restoreDefinitions = (
  model: DatabaseSchema,
  definitions: ExtractDefinitions,
): Effect.Effect<RestoredDefinitions> =>
  Effect.gen(function* () {
    const checkIndex = indexSources(Array.isArray(definitions.checks) ? definitions.checks : []);
    const generatedIndex = indexSources(
      Array.isArray(definitions.generated) ? definitions.generated : [],
    );
    const refusals: DefinitionRefusal[] = [];
    const kept: DatabaseTable[] = [];
    for (const table of model.tables) {
      const restoration = yield* restoreTable(table, checkIndex, generatedIndex);
      refusals.push(...restoration.refusals);
      if (restoration.refusals.length === 0) {
        kept.push(restoration.table);
      }
    }
    return { model: { ...model, tables: kept }, refusals };
  });
