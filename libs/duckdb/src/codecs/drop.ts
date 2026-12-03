import { Effect } from "effect";

import { located, make, parseError } from "@uncutsql/codec";
import type { Codec, ParseError } from "@uncutsql/codec";

import { finish, need, peek, phrase, reader, take } from "./create-table/clauses.ts";
import type { DdlSyntax, QualifiedName, Reader } from "./create-table/clauses.ts";
import { ddlMessages } from "./create-table/clauses.ts";
import { encodeRelation } from "./data.ts";
import { encodeError } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { DuckdbNames } from "./lexical.ts";
import { notSupportedYet } from "./unsupported.ts";

/*
 * `DROP SCHEMA | TABLE | VIEW | INDEX name [RESTRICT]`. DuckDB drops one object per statement.
 * `RESTRICT` is its default, kept for formatting. `IF EXISTS` and `CASCADE` are not supported
 * yet. Absent optional fields are omitted.
 */

/** `DROP SCHEMA name [RESTRICT]`. */
export interface DropSchema {
  readonly _tag: "DropSchema";
  readonly name: string;
  readonly restrict?: true;
}

/** `DROP TABLE [schema.]name [RESTRICT]`. */
export interface DropTable {
  readonly _tag: "DropTable";
  readonly name: string;
  readonly restrict?: true;
  readonly schema?: string;
}

/** `DROP VIEW [schema.]name [RESTRICT]`. */
export interface DropView {
  readonly _tag: "DropView";
  readonly name: string;
  readonly restrict?: true;
  readonly schema?: string;
}

/** `DROP INDEX [schema.]name [RESTRICT]`: the schema is the index's, which is its table's. */
export interface DropIndex {
  readonly _tag: "DropIndex";
  readonly name: string;
  readonly restrict?: true;
  readonly schema?: string;
}

/** The codecs the DROP statements are built from. */
export interface DropRules {
  readonly names: DuckdbNames;
  readonly syntax: DdlSyntax;
}

type Drop = DropIndex | DropSchema | DropTable | DropView;

const dropRule = <A extends Drop>(
  { names, syntax }: DropRules,
  tag: A["_tag"],
  object: "INDEX" | "SCHEMA" | "TABLE" | "VIEW",
): Codec<A> => {
  const qualified = object !== "SCHEMA";
  const words = {
    cascade: keyword("CASCADE"),
    drop: keyword("DROP"),
    ifExists: phrase("IF EXISTS"),
    object: keyword(object),
    restrict: keyword("RESTRICT"),
  };
  const unread = (
    state: Reader,
    form: Codec<void>,
    subject: string,
  ): Effect.Effect<void, ParseError> =>
    Effect.gen(function* () {
      if (yield* peek(state, form)) {
        return yield* Effect.fail(notSupportedYet(yield* syntax.tokenStart(state.cursor), subject));
      }
    });
  const target = (state: Reader): Effect.Effect<QualifiedName, ParseError> =>
    Effect.gen(function* () {
      if (qualified) {
        return yield* syntax.decodeQualifiedName(names, state);
      }
      const name = yield* need(state, names.columnId);
      yield* syntax.rejectForms(state, [[syntax.dot, ddlMessages.qualifiedName]]);
      return { name };
    });
  return located(
    tag,
    make<A>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.object)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, `DROP ${object}`));
          }
          yield* unread(state, words.ifExists, `DROP ${object} IF EXISTS`);
          const found = yield* target(state);
          yield* unread(state, words.cascade, `DROP ${object} … CASCADE`);
          const restrict = (yield* take(state, words.restrict)) !== undefined;
          return finish(state, {
            _tag: tag,
            name: found.name,
            ...(restrict ? { restrict: true as const } : {}),
            ...(found.schema === undefined ? {} : { schema: found.schema }),
          } as A);
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (typeof value !== "object" || value === null || value._tag !== tag) {
            return yield* encodeError(`Expected a DROP ${object} statement`);
          }
          const schema = "schema" in value ? value.schema : undefined;
          if (!qualified && schema !== undefined) {
            return yield* encodeError("DROP SCHEMA takes an unqualified name");
          }
          const name = yield* encodeRelation(
            names,
            syntax,
            schema === undefined ? { name: value.name } : { name: value.name, schema },
          );
          return `DROP ${object} ${name}${value.restrict === true ? " RESTRICT" : ""}`;
        }),
    }),
  );
};

/** Builds `DROP INDEX`. */
export const dropIndexRule = (rules: DropRules): Codec<DropIndex> =>
  dropRule<DropIndex>(rules, "DropIndex", "INDEX");

/** Builds `DROP SCHEMA`. */
export const dropSchemaRule = (rules: DropRules): Codec<DropSchema> =>
  dropRule<DropSchema>(rules, "DropSchema", "SCHEMA");

/** Builds `DROP TABLE`. */
export const dropTableRule = (rules: DropRules): Codec<DropTable> =>
  dropRule<DropTable>(rules, "DropTable", "TABLE");

/** Builds `DROP VIEW`. */
export const dropViewRule = (rules: DropRules): Codec<DropView> =>
  dropRule<DropView>(rules, "DropView", "VIEW");
