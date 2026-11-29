import { located, optional, repeat, struct, transform } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { lexeme } from "../../operators/lexeme.ts";
import type { Named } from "../../operators/named-constraint.ts";
import type { ColumnConstraint } from "../column-constraint.ts";
import type { SqliteLexical } from "../lexical.ts";

export interface ColumnDefinition<Constraint = ColumnConstraint> {
  readonly constraints: readonly Constraint[];
  readonly name: string;
  readonly typeName: string | undefined;
}

/**
 * A column definition, and the `CONSTRAINT name` label that ends it without a
 * constraint. A table definition carries that label over to the next item.
 */
export interface ColumnWithLabel<Constraint = ColumnConstraint> {
  readonly column: ColumnDefinition<Constraint>;
  readonly label: string | undefined;
}

/** The rules a column definition is built from. */
export interface ColumnDefinitionRules<Constraint, E = never, R = never> {
  readonly constraint: Codec<Constraint, E, R>;
  /** The column names, declared types and constraint labels. */
  readonly lexical: SqliteLexical;
}

/** A column constraint: tagged and optionally named. */
type AnyColumnConstraint = Named<{ readonly _tag: string }>;

/** Builds a column definition that also returns its trailing constraint label. */
export const columnWithLabelRule = <Constraint extends AnyColumnConstraint, E = never, R = never>({
  constraint,
  lexical,
}: ColumnDefinitionRules<Constraint, E, R>): Codec<ColumnWithLabel<Constraint>, E, R> =>
  transform(
    lexeme(
      located(
        "ColumnDefinition",
        struct(
          {
            name: lexical.names.nameIdentifier,
            typeName: optional(lexical.typeNames.columnDeclaration),
            constraints: repeat(lexical.constraintLabels.constraintEntry(constraint), {
              join: " ",
            }),
          },
          " ",
        ),
      ),
    ),
    {
      decode: ({ constraints: entries, ...fields }): ColumnWithLabel<Constraint> => {
        let label: string | undefined;
        const constraints: Constraint[] = [];
        for (const entry of entries) {
          if (typeof entry === "string") {
            label = entry;
          } else {
            label = entry.name ?? label;
            constraints.push(label === undefined ? entry : { ...entry, name: label });
          }
        }
        return { column: { ...fields, constraints }, label };
      },
      encode: ({ column, label }) =>
        label !== undefined && label !== column.constraints.at(-1)?.name
          ? { ...column, constraints: [...column.constraints, label] }
          : column,
    },
  );

/** Builds a column definition: a name, an optional type name and constraints. */
export const columnDefinitionRule = <Constraint extends AnyColumnConstraint, E = never, R = never>(
  rules: ColumnDefinitionRules<Constraint, E, R>,
): Codec<ColumnDefinition<Constraint>, E, R> =>
  transform(columnWithLabelRule(rules), {
    decode: ({ column }) => column,
    encode: (column: ColumnDefinition<Constraint>) => ({ column, label: undefined }),
  });
