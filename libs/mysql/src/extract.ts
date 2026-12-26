import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type {
  Constraint,
  DatabaseSchema,
  DatabaseTable,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";
import { tableKey } from "@uncutsql/core";

import type {
  CheckElement,
  DefaultAttribute,
  GeneratedAttribute,
} from "./codecs/create-table/types.ts";
import { grammar } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import { constraintNames } from "./model/constraint-names.ts";
import { checkModel, columnAttributeModel } from "./model/constraints.ts";
import { relationLabel } from "./model/identity.ts";

/*
 * MYF-11 internal slice: restore `Check`, generated-column and column-`Default` expressions into
 * a model from raw catalog definition text (INFORMATION_SCHEMA.CHECK_CLAUSE, GENERATION_EXPRESSION
 * and COLUMN_DEFAULT). The envelope is the raw operand text plus an explicit catalog kind in
 * dedicated `checks`, `generated` and `defaults` collections; full `CHECK (…)`/`DEFAULT …`
 * element text is a different interface and is refused, never heuristically accepted. Internal
 * relative-path module only: no package export, no capability claim, no MYF-11/MYF-03 closure,
 * no live-catalog compatibility claim.
 *
 * Identity is exact (`tableKey`, no folding): a definition restores the model check whose live
 * name and table identity match it exactly, the generated column or default column whose exact
 * name and owning table identity match, and unknown records are ignored, even malformed ones.
 * The three collections are indexed and matched in separate passes, so check, generated and
 * default names cannot collide. Any missing, duplicate, wrong-kind, null-text, malformed-modeled
 * or unparseable definition refuses the WHOLE table (omitted from the result), while other
 * tables continue and every refusal is collected in model order: `constraintNames` order for
 * checks, then column order for generated expressions, then column order for defaults. The
 * default pass is activated exactly when `defaults` is supplied (any value but `undefined`);
 * when absent, every legacy CHECK/generated result is preserved. The input model is never
 * mutated, and restoring an already-restored model from the same definitions is idempotent.
 */

/** One raw catalog definition, as read from the catalog. */
export interface DefinitionSource {
  /**
   * The catalog kind: `"check"` restores a `Check`, `"generated"` a generated column,
   * `"default-expression"`/`"default-now"`/`"default-literal"` a column default.
   */
  readonly kind: string;
  /**
   * The constraint's live name, or the owning column's exact name for a generated or default
   * record.
   */
  readonly name: string;
  /** The owning table's exact identity. */
  readonly table: TableIdentity;
  /** The raw operand text; `null` when the catalog read no text (SQL NULL). */
  readonly text: string | null;
  /** The catalog unit the definition was read from, copied to any refusal. */
  readonly unit?: string;
}

/** The definitions read from the catalog, by collection. */
export interface ExtractDefinitions {
  readonly checks?: readonly DefinitionSource[];
  /**
   * Column defaults. Activated exactly when supplied: `undefined` alone skips the default pass
   * and preserves every legacy result; any other value, including `null` or a non-array,
   * activates it with an empty index.
   */
  readonly defaults?: readonly DefinitionSource[] | undefined;
  readonly generated?: readonly DefinitionSource[];
}

/** A definition that could not restore its model check, generated column or column default. */
export interface DefinitionRefusal {
  readonly category: "unsupported";
  readonly detail: string;
  /**
   * `"check constraint"` for a check, `"generated column expression"` for a generated column,
   * `"column default"` for a column default.
   */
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

/**
 * One complete column attribute, with trivia. NOW sources are decoded through the synthetic
 * `DEFAULT ${text}` envelope: full `DEFAULT …` wrappers become a double DEFAULT and fail, and
 * trailing text (ON UPDATE, SHOW CREATE) fails the complete-input check.
 */
const columnAttributeDocument = document(grammar.columnAttribute, trivia);

/** The modeled default forms, as own keys of a `Default` constraint's properties. */
const defaultForms = ["expression", "now", "literal"] as const;

type DefaultForm = (typeof defaultForms)[number];

/**
 * The modeled default's form: OWN-KEY presence of exactly one of `expression`, `now` or
 * `literal`, independent of the value, so reduced `{expression:null}`/`{literal:null}` stay
 * recognizable. Unrelated properties and sentinels are allowed and do not count as forms;
 * no-key, unknown-only and multiple-key forms are malformed (undefined here), never resolved by
 * priority or guesswork.
 */
const modeledDefaultForm = (
  properties: Readonly<Record<string, SchemaValue>>,
): DefaultForm | undefined => {
  const present = defaultForms.filter((form) => Object.hasOwn(properties, form));
  return present.length === 1 ? present[0] : undefined;
};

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

/** Restores one table's checks, generated columns and defaults; any refusal omits the whole table. */
const restoreTable = (
  table: DatabaseTable,
  checkIndex: ReadonlyMap<string, readonly DefinitionSource[]>,
  generatedIndex: ReadonlyMap<string, readonly DefinitionSource[]>,
  defaultIndex: ReadonlyMap<string, readonly DefinitionSource[]> | undefined,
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
    // The default pass, in column order over its own index so check, generated and default
    // names cannot collide; its refusals append after the generated refusals. Activated exactly
    // when the defaults collection was supplied (defaultIndex defined); absent, every legacy
    // CHECK/generated result is preserved untouched.
    if (defaultIndex !== undefined) {
      for (const column of table.columns) {
        for (const original of column.constraints) {
          if (original.kind !== "Default") {
            continue;
          }
          const refuse = (detail: string, source?: DefinitionSource): void => {
            refusals.push({
              category: "unsupported",
              detail,
              kind: "column default",
              name: `${label}.${column.name}`,
              ...(source?.unit === undefined ? {} : { unit: source.unit }),
            });
          };
          // Common validation order: missing, duplicate, malformed modeled form, wrong kind,
          // null text, then form-specific parsing. SQL NULL text is never a NullLiteral or a
          // silent default removal.
          const matches = defaultIndex.get(sourceKey(table.identity, column.name)) ?? [];
          if (matches.length === 0) {
            refuse("no definition was read");
            continue;
          }
          if (matches.length > 1) {
            refuse("multiple definitions were read", matches[0]);
            continue;
          }
          const source = matches[0]!;
          const form = modeledDefaultForm(original.properties);
          if (form === undefined) {
            refuse("modeled default must have exactly one of expression, now or literal", source);
            continue;
          }
          const required = `default-${form}`;
          if (source.kind !== required) {
            refuse(`expected ${required} definition, found ${source.kind}`, source);
            continue;
          }
          if (typeof source.text !== "string") {
            refuse("no text was read", source);
            continue;
          }
          if (form === "literal") {
            // Recognized for envelope stability but always refused in this slice; literal text
            // is never parsed or approximated.
            refuse("literal default restoration is outside this slice", source);
            continue;
          }
          if (form === "expression") {
            const parsed = yield* Effect.result(expressionDocument.decode(source.text));
            if (Result.isFailure(parsed)) {
              refuse(
                `definition text is not one complete expression: ${parsed.failure.message}`,
                source,
              );
              continue;
            }
            // AST-based, so case and parenthesized variants cannot bypass it; a quoted string
            // 'NULL' is a StringLiteral and is not SQL NULL. Reconsidered only after raw MySQL
            // catalog evidence.
            if (parsed.success._tag === "NullLiteral") {
              refuse(
                "null default expression restoration is outside this slice pending raw MySQL evidence",
                source,
              );
              continue;
            }
            // Only the modeled expression merges; every other original field is preserved.
            const attribute: DefaultAttribute = { _tag: "Default", expression: parsed.success };
            const modeled = columnAttributeModel(attribute)!;
            replacements.set(original, {
              ...original,
              properties: { ...original.properties, expression: modeled.properties["expression"]! },
            });
            continue;
          }
          // form === "now": the synthetic DEFAULT-plus-text envelope must parse as a NOW
          // default whose precision exactly equals the modeled one; never silently changed.
          const parsed = yield* Effect.result(
            columnAttributeDocument.decode(`DEFAULT ${source.text}`),
          );
          if (Result.isFailure(parsed)) {
            refuse(
              `definition text is not one complete DEFAULT operand: ${parsed.failure.message}`,
              source,
            );
            continue;
          }
          const attribute = parsed.success;
          if (attribute._tag !== "Default" || !("now" in attribute)) {
            refuse("default text is not a NOW default", source);
            continue;
          }
          const modeledNow = original.properties["now"];
          if (attribute.now !== modeledNow) {
            refuse(
              `default precision ${attribute.now} does not match modeled precision ${String(modeledNow)}`,
              source,
            );
            continue;
          }
          // Only the modeled now merges; OnUpdate, storage and every other field are preserved.
          const modeled = columnAttributeModel(attribute)!;
          replacements.set(original, {
            ...original,
            properties: { ...original.properties, now: modeled.properties["now"]! },
          });
        }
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
 * Restores the modeled `Check`, generated-column and column-`Default` expressions from raw
 * catalog definitions. Every model check needs exactly one `"check"` source, every generated
 * column exactly one `"generated"` source, and — only when the `defaults` collection is
 * supplied — every modeled default exactly one `"default-expression"`, `"default-now"` or
 * `"default-literal"` source. Expression and NOW operand text is parsed as one complete
 * operand; literal sources are recognized for envelope stability but always reach the
 * slice-boundary refusal after common validation, their text never parsed. Any failure
 * refuses the whole table, other tables continue, and unknown records are ignored. Neither
 * the input model nor the definitions are mutated; namespaces, views, foreign keys and
 * unrelated fields are preserved, and no dependent is calculated, normalized or written.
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
    // Activation is exactly `defaults !== undefined`: absent preserves every legacy result;
    // any other supplied value, including null or a non-array, activates an empty index.
    const defaultIndex =
      definitions.defaults === undefined
        ? undefined
        : indexSources(Array.isArray(definitions.defaults) ? definitions.defaults : []);
    const refusals: DefinitionRefusal[] = [];
    const kept: DatabaseTable[] = [];
    for (const table of model.tables) {
      const restoration = yield* restoreTable(table, checkIndex, generatedIndex, defaultIndex);
      refusals.push(...restoration.refusals);
      if (restoration.refusals.length === 0) {
        kept.push(restoration.table);
      }
    }
    return { model: { ...model, tables: kept }, refusals };
  });
