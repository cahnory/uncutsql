import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import { tableElementRule, typedElementRule } from "./create-table/create-table.ts";
import type { CreateTableRules } from "./create-table/create-table.ts";
import type { PartitionBound, TableElement } from "./create-table/types.ts";
import type { DroppedTable } from "./drop-table.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { encodeCreateOptions, takeCreateOptions } from "./options.ts";
import type { CreateOption } from "./options.ts";

/**
 * `CREATE FOREIGN TABLE [IF NOT EXISTS] [schema.]name ( element [, …] ) [INHERITS (…)] SERVER s
 * [OPTIONS (…)]`, or `… name PARTITION OF parent [( element, … )] bound SERVER s [OPTIONS (…)]`
 * (ADR 0073 Decision 9.1). The elements are those of `CREATE TABLE`, so keys and exclusion
 * constraints parse and replay refuses them as PostgreSQL does; a column may carry `OPTIONS`.
 */
export interface CreateForeignTable {
  readonly _tag: "CreateForeignTable";
  readonly elements: readonly TableElement[];
  readonly ifNotExists: boolean;
  readonly inherits?: readonly { readonly name: string; readonly schema?: string }[];
  readonly name: string;
  /** At least one option when present, in written order. */
  readonly options?: readonly CreateOption[];
  /** The elements are then column options and table constraints, as for a partition of a table. */
  readonly partitionOf?: {
    readonly bound: PartitionBound;
    readonly parent: { readonly name: string; readonly schema?: string };
  };
  readonly schema?: string;
  readonly server: string;
}

/** `DROP FOREIGN TABLE [IF EXISTS] [schema.]name [, …] [CASCADE | RESTRICT]`. */
export interface DropForeignTable {
  readonly _tag: "DropForeignTable";
  /** `CASCADE`, written; `RESTRICT` is the default and is not kept. */
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly tables: readonly DroppedTable[];
}

const words = {
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  foreignTable: phrase("FOREIGN TABLE"),
  ifExists: phrase("IF EXISTS"),
  ifNotExists: phrase("IF NOT EXISTS"),
  inherits: keyword("INHERITS"),
  partitionOf: phrase("PARTITION OF"),
  server: keyword("SERVER"),
};

/** Builds `CREATE FOREIGN TABLE`; `rules.columnDefinition` is the column of a foreign table. */
export const createForeignTableRule = (rules: CreateTableRules): Codec<CreateForeignTable> => {
  const { names } = rules;
  const element = tableElementRule(rules);
  const typedElement = typedElementRule(rules);
  return located(
    "CreateForeignTable",
    make<CreateForeignTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.foreignTable)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE FOREIGN TABLE"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const target = yield* decodeQualifiedName(names, state);
          const elements: TableElement[] = [];
          let partitionOf: CreateForeignTable["partitionOf"];
          let inherits: CreateForeignTable["inherits"];
          if ((yield* take(state, words.partitionOf)) !== undefined) {
            const parent = yield* decodeQualifiedName(names, state);
            if ((yield* take(state, openParen)) !== undefined) {
              do {
                elements.push(yield* need(state, typedElement));
              } while ((yield* take(state, comma)) !== undefined);
              yield* need(state, closeParen);
            }
            partitionOf = { bound: yield* need(state, rules.partitionBound), parent };
          } else {
            yield* need(state, openParen);
            if ((yield* take(state, closeParen)) === undefined) {
              do {
                elements.push(yield* need(state, element));
              } while ((yield* take(state, comma)) !== undefined);
              yield* need(state, closeParen);
            }
            if ((yield* take(state, words.inherits)) !== undefined) {
              yield* need(state, openParen);
              const parents = [yield* decodeQualifiedName(names, state)];
              while ((yield* take(state, comma)) !== undefined) {
                parents.push(yield* decodeQualifiedName(names, state));
              }
              yield* need(state, closeParen);
              inherits = parents;
            }
          }
          yield* need(state, words.server);
          const server = yield* need(state, names.columnId);
          const options = yield* takeCreateOptions(names, state);
          return finish(state, {
            _tag: "CreateForeignTable" as const,
            elements,
            ifNotExists,
            ...(inherits === undefined ? {} : { inherits }),
            name: target.name,
            ...(options === undefined ? {} : { options }),
            ...(partitionOf === undefined ? {} : { partitionOf }),
            ...(target.schema === undefined ? {} : { schema: target.schema }),
            server,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.elements)) {
            return yield* encodeError("CREATE FOREIGN TABLE needs an element list");
          }
          if (value.partitionOf !== undefined && value.inherits !== undefined) {
            return yield* encodeError("A foreign partition takes no INHERITS");
          }
          const target = yield* encodeQualifiedName(
            names,
            value.schema === undefined
              ? { name: value.name }
              : { name: value.name, schema: value.schema },
          );
          const items: string[] = [];
          for (const item of value.elements) {
            items.push(
              `  ${yield* (value.partitionOf === undefined ? element : typedElement).encode(item)}`,
            );
          }
          const list = items.length === 0 ? "()" : `(\n${items.join(",\n")}\n)`;
          const body =
            value.partitionOf === undefined
              ? list
              : `PARTITION OF ${yield* encodeQualifiedName(names, value.partitionOf.parent)}${items.length === 0 ? "" : ` ${list}`} ${yield* rules.partitionBound.encode(value.partitionOf.bound)}`;
          const parents: string[] = [];
          if (value.inherits !== undefined) {
            if (!Array.isArray(value.inherits) || value.inherits.length === 0) {
              return yield* encodeError("INHERITS needs at least one parent");
            }
            for (const parent of value.inherits) {
              parents.push(yield* encodeQualifiedName(names, parent));
            }
          }
          return [
            `CREATE FOREIGN TABLE ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${target} ${body}`,
            ...(value.inherits === undefined ? [] : [`INHERITS (${parents.join(", ")})`]),
            `SERVER ${yield* names.columnId.encode(value.server)}`,
            ...(value.options === undefined
              ? []
              : [yield* encodeCreateOptions(names, value.options)]),
          ].join(" ");
        }),
    }),
  );
};

/** Builds `DROP FOREIGN TABLE`. */
export const dropForeignTableRule = (names: PostgresNames): Codec<DropForeignTable> =>
  located(
    "DropForeignTable",
    make<DropForeignTable>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.foreignTable)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP FOREIGN TABLE"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const tables: DroppedTable[] = [yield* decodeQualifiedName(names, state)];
          while ((yield* take(state, comma)) !== undefined) {
            tables.push(yield* decodeQualifiedName(names, state));
          }
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropForeignTable" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            tables,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!Array.isArray(value.tables) || value.tables.length === 0) {
            return yield* encodeError("A DROP FOREIGN TABLE names at least one table");
          }
          if (
            (value.ifExists !== undefined && value.ifExists !== true) ||
            (value.cascade !== undefined && value.cascade !== true)
          ) {
            return yield* encodeError("A foreign table drop's flags are true when present");
          }
          const written = yield* Effect.forEach(value.tables as readonly DroppedTable[], (item) =>
            encodeQualifiedName(names, item),
          );
          return `DROP FOREIGN TABLE ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
