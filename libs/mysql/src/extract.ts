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

import { grammar } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import { constraintNames } from "./model/constraint-names.ts";
import { columnAttributeModel } from "./model/constraints.ts";
import { relationLabel } from "./model/identity.ts";

/*
 * Restores into a model the expressions that the canonical model reduces to presence or `null`:
 * `CHECK` constraints, generated columns and column defaults. The texts are operands as the
 * catalog returns them (`CHECK_CLAUSE`, `GENERATION_EXPRESSION`, `COLUMN_DEFAULT`), and the model
 * says what each one is.
 */

/** One catalog text. */
export interface DeparsedDefinition {
  readonly text: string;
  /** The caller's address of the object; a refusal of this text carries it. */
  readonly unit?: string;
}

/**
 * The catalog texts, by exact name and table identity, without folding. A text whose object the
 * model does not hold is ignored.
 */
export interface ExtractDefinitions {
  /** The clause of each `CHECK` constraint; `name` is the constraint. */
  readonly checks?: readonly (DeparsedDefinition & {
    readonly name: string;
    readonly table: TableIdentity;
  })[];
  /** The default or the generated expression of each column. */
  readonly columns?: readonly (DeparsedDefinition & {
    readonly column: string;
    readonly table: TableIdentity;
  })[];
}

/** A definition that could not restore its check, generated column or column default. */
export interface DefinitionRefusal {
  readonly category: "unsupported";
  readonly detail: string;
  /** `"check constraint"`, `"generated column expression"` or `"column default"`. */
  readonly kind: string;
  /** `relationLabel(table)` + `"."` + the constraint's or the column's name. */
  readonly name: string;
  /** The definition's unit, when one was read. */
  readonly unit?: string;
}

/** The model with its definitions, without the tables whose definition was refused. */
export interface RestoredDefinitions {
  readonly model: DatabaseSchema;
  readonly refusals: readonly DefinitionRefusal[];
}

/** The constraint with its text restored, or why the text is refused. */
type Restored = Result.Result<Constraint, string>;

/** One complete expression, with trivia. */
const expressionDocument = document(grammar.expression, trivia);

/** One complete column attribute, with trivia. */
const columnAttributeDocument = document(grammar.columnAttribute, trivia);

const withProperty = (constraint: Constraint, key: string, value: unknown): Constraint => ({
  ...constraint,
  properties: { ...constraint.properties, [key]: value as SchemaValue },
});

const restoreExpression = (constraint: Constraint, text: string): Effect.Effect<Restored> =>
  Effect.map(Effect.result(expressionDocument.decode(text)), (parsed): Restored => {
    if (Result.isFailure(parsed)) {
      return Result.fail(
        `definition text is not one complete expression: ${parsed.failure.message}`,
      );
    }
    if (constraint.kind === "Default" && parsed.success._tag === "NullLiteral") {
      return Result.fail("null default expression restoration is not supported");
    }
    return Result.succeed(withProperty(constraint, "expression", parsed.success));
  });

/** A `NOW` default text is the operand of `DEFAULT`, with the precision the model holds. */
const restoreNow = (constraint: Constraint, text: string): Effect.Effect<Restored> =>
  Effect.map(
    Effect.result(columnAttributeDocument.decode(`DEFAULT ${text}`)),
    (parsed): Restored => {
      if (Result.isFailure(parsed)) {
        return Result.fail(
          `definition text is not one complete DEFAULT operand: ${parsed.failure.message}`,
        );
      }
      const attribute = parsed.success;
      if (attribute._tag !== "Default" || !("now" in attribute)) {
        return Result.fail("default text is not a NOW default");
      }
      const precision = columnAttributeModel(attribute)!.properties["now"];
      return precision === constraint.properties["now"]
        ? Result.succeed(constraint)
        : Result.fail(
            `default precision ${String(precision)} does not match modeled precision ${String(constraint.properties["now"])}`,
          );
    },
  );

const restoreColumnConstraint = (constraint: Constraint, text: string): Effect.Effect<Restored> => {
  if (constraint.kind === "Default") {
    if (Object.hasOwn(constraint.properties, "literal")) {
      return Effect.succeed(Result.fail("literal default restoration is not supported"));
    }
    if (Object.hasOwn(constraint.properties, "now")) {
      return restoreNow(constraint, text);
    }
  }
  return restoreExpression(constraint, text);
};

/** The exact identity of a check or a column. */
const memberKey = (table: TableIdentity, name: string): string =>
  JSON.stringify([tableKey(table), name]);

/** Restores one table's checks, then its columns in order. */
const restoreTable = (
  table: DatabaseTable,
  checks: ReadonlyMap<string, DeparsedDefinition>,
  columns: ReadonlyMap<string, DeparsedDefinition>,
): Effect.Effect<{ refusals: DefinitionRefusal[]; table: DatabaseTable }> =>
  Effect.gen(function* () {
    const refusals: DefinitionRefusal[] = [];
    const replacements = new Map<Constraint, Constraint>();

    const read = (
      kind: string,
      name: string,
      constraint: Constraint,
      definition: DeparsedDefinition | undefined,
      restore: (constraint: Constraint, text: string) => Effect.Effect<Restored>,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const restored: Restored =
          definition === undefined
            ? Result.fail("no definition was read")
            : yield* restore(constraint, definition.text);
        if (Result.isSuccess(restored)) {
          replacements.set(constraint, restored.success);
          return;
        }
        refusals.push({
          category: "unsupported",
          detail: restored.failure,
          kind,
          name: `${relationLabel(table.identity)}.${name}`,
          ...(definition?.unit === undefined ? {} : { unit: definition.unit }),
        });
      });

    for (const named of constraintNames(table)) {
      if (named.kind === "Check") {
        yield* read(
          "check constraint",
          named.name,
          named.constraint,
          checks.get(memberKey(table.identity, named.name)),
          restoreExpression,
        );
      }
    }
    for (const column of table.columns) {
      for (const constraint of column.constraints) {
        if (constraint.kind === "Generated" || constraint.kind === "Default") {
          yield* read(
            constraint.kind === "Generated" ? "generated column expression" : "column default",
            column.name,
            constraint,
            columns.get(memberKey(table.identity, column.name)),
            restoreColumnConstraint,
          );
        }
      }
    }

    const restore = (item: Constraint): Constraint => replacements.get(item) ?? item;
    return {
      refusals,
      table: {
        ...table,
        columns: table.columns.map((column) => ({
          ...column,
          constraints: column.constraints.map(restore),
        })),
        constraints: table.constraints.map(restore),
      },
    };
  });

/**
 * Puts the definitions into a canonical model. A text the subset rejects, or a missing one, yields
 * a refusal and drops its whole table; the other tables continue. Literal defaults and `NULL`
 * default expressions are refused. The inputs are not mutated.
 */
export const restoreDefinitions = (
  model: DatabaseSchema,
  definitions: ExtractDefinitions,
): Effect.Effect<RestoredDefinitions> =>
  Effect.gen(function* () {
    const checks = new Map(
      (definitions.checks ?? []).map((item) => [memberKey(item.table, item.name), item]),
    );
    const columns = new Map(
      (definitions.columns ?? []).map((item) => [memberKey(item.table, item.column), item]),
    );
    const refusals: DefinitionRefusal[] = [];
    const tables: DatabaseTable[] = [];
    for (const table of model.tables) {
      const restored = yield* restoreTable(table, checks, columns);
      refusals.push(...restored.refusals);
      if (restored.refusals.length === 0) {
        tables.push(restored.table);
      }
    }
    return { model: { ...model, tables }, refusals };
  });
