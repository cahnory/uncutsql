import { Effect, Result } from "effect";

import { commit, EncodeError, make, optional, ParseError, read, transform } from "@uncutsql/codec";
import type { Codec, SourceNode } from "@uncutsql/codec";

import type { Named } from "../../operators/named-constraint.ts";
import { parenthesized } from "../../operators/parenthesized.ts";
import { punctuation } from "../../operators/punctuation.ts";
import type {
  ColumnDefinition,
  ColumnWithLabel,
} from "../column-definition/column-definition-rule.ts";
import type { SqliteLexical } from "../lexical.ts";
import type { TableConstraint } from "../table-constraint.ts";

export interface TableDefinition<Column = ColumnDefinition, Constraint = TableConstraint> {
  readonly columns: readonly Column[];
  readonly tableConstraints: readonly Constraint[];
}

/** The rules a table definition is built from. */
export interface TableDefinitionRules<
  ColumnConstraint,
  Constraint,
  E1 = never,
  R1 = never,
  E2 = never,
  R2 = never,
> {
  /** A column definition with its trailing label, as built by `columnWithLabelRule`. */
  readonly column: Codec<ColumnWithLabel<ColumnConstraint>, E1, R1>;
  /** The constraint labels. */
  readonly lexical: SqliteLexical;
  readonly tableConstraint: Codec<Constraint, E2, R2>;
}

/** A column or table constraint: tagged and optionally named. */
type AnyConstraint = Named<{ readonly _tag: string }>;

const comma = optional(
  transform(punctuation(",", ", "), {
    decode: () => true as const,
    encode: (_value: true) => undefined,
  }),
);

/**
 * Builds a table definition over its column and table constraint codecs.
 * SQLite requires at least one column and puts table constraints after columns.
 */
export const tableDefinitionRule = <
  ColumnConstraint extends AnyConstraint,
  Constraint extends AnyConstraint,
  E1 = never,
  R1 = never,
  E2 = never,
  R2 = never,
>({
  column,
  lexical,
  tableConstraint,
}: TableDefinitionRules<ColumnConstraint, Constraint, E1, R1, E2, R2>): Codec<
  TableDefinition<ColumnDefinition<ColumnConstraint>, Constraint>,
  E1 | E2,
  R1 | R2
> => {
  type Definition = TableDefinition<ColumnDefinition<ColumnConstraint>, Constraint>;
  const { constraintEntry, constraintLabel } = lexical.constraintLabels;
  const tableConstraintEntry = constraintEntry(tableConstraint);
  const columnDefinition = (value: ColumnDefinition<ColumnConstraint>) =>
    column.encode({ column: value, label: undefined });
  return parenthesized(
    make<Definition, E1 | E2, R1 | R2>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const first = yield* column.decode(cursor);
          const columns: ColumnDefinition<ColumnConstraint>[] = [first.value.column];
          const tableConstraints: Constraint[] = [];
          const nodes: SourceNode[] = [...first.nodes];
          let next = first.next;
          let label = first.value.label;
          let seenTableConstraint = false;
          while (true) {
            const separator = yield* comma.decode(next);
            if (separator.value === undefined && !seenTableConstraint) {
              break;
            }
            const constraint = yield* Effect.result(tableConstraintEntry.decode(separator.next));
            if (Result.isSuccess(constraint)) {
              if (seenTableConstraint && separator.value !== undefined) {
                label = undefined;
              }
              seenTableConstraint = true;
              const value = constraint.success.value;
              if (typeof value === "string") {
                label = value;
              } else {
                label = value.name ?? label;
                tableConstraints.push(label === undefined ? value : { ...value, name: label });
              }
              nodes.push(...constraint.success.nodes);
              next = constraint.success.next;
            } else {
              const failure = constraint.failure;
              // Only a parse error that did not commit lets the item be a column.
              const backtrack = failure instanceof ParseError && !failure.committed;
              if (separator.value === undefined && backtrack) {
                break;
              }
              if (!backtrack || seenTableConstraint) {
                return yield* Effect.fail(failure);
              }
              const item = yield* commit(column).decode(separator.next);
              columns.push(item.value.column);
              label = item.value.label;
              nodes.push(...item.nodes);
              next = item.next;
            }
          }
          return read({ columns, tableConstraints }, next, nodes);
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.columns.length === 0) {
            return yield* Effect.fail(
              new EncodeError({ message: "A table needs at least one column" }),
            );
          }
          const columns = yield* Effect.forEach(value.columns, columnDefinition);
          const constraints = yield* Effect.forEach(value.tableConstraints, tableConstraint.encode);
          // The first table constraint inherits the final column label. An empty
          // table constraint followed by a comma clears it for an unnamed body.
          const finalLabel = value.columns.at(-1)?.constraints.at(-1)?.name;
          if (
            finalLabel !== undefined &&
            constraints.length &&
            value.tableConstraints[0]?.name === undefined
          ) {
            columns.push(yield* constraintLabel.encode(finalLabel));
          }
          return [...columns, ...constraints].join(", ");
        }),
    }),
  );
};
