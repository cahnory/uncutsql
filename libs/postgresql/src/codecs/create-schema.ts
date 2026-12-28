import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
import type { CreateIndex } from "./create-index.ts";
import type { CreateSequence } from "./create-sequence.ts";
import { finish, need, phrase, reader, rejectForms, take } from "./create-table/clauses.ts";
import type { Reader } from "./create-table/clauses.ts";
import type { CreateTable } from "./create-table/types.ts";
import type { CreateTrigger } from "./create-trigger.ts";
import type { CreateView } from "./create-view.ts";
import { rejectAt } from "./expression/members.ts";
import type { GrantPrivileges } from "./grant.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/**
 * A schema element: the statements PostgreSQL accepts after the schema name, kept in written
 * order. `CREATE TABLE` covers the forms of the statement codec.
 */
export type SchemaElement =
  | CreateIndex
  | CreateSequence
  | CreateTable
  | CreateTrigger
  | CreateView
  | GrantPrivileges;

/**
 * `CREATE SCHEMA [IF NOT EXISTS] [name] [AUTHORIZATION role_spec] [element …]`. At least one of
 * `name` and `authorization` is present; without a name the schema is named after the role.
 * `authorization` is a folded role name or one of `CURRENT_ROLE`, `CURRENT_USER`, `SESSION_USER`.
 * `IF NOT EXISTS` never comes with elements. The diagnostics about `public`, `pg_` names and
 * `information_schema` belong to the model, not to the parser.
 */
export interface CreateSchema {
  readonly _tag: "CreateSchema";
  readonly authorization?: string;
  readonly elements?: readonly SchemaElement[];
  readonly ifNotExists: boolean;
  readonly name?: string;
}

/** The codecs of the statements that can be schema elements. */
export interface CreateSchemaRules {
  readonly createIndex: Codec<CreateIndex>;
  readonly createSequence: Codec<CreateSequence>;
  readonly createTable: Codec<CreateTable>;
  readonly createTrigger: Codec<CreateTrigger>;
  readonly createView: Codec<CreateView>;
  readonly grantPrivileges: Codec<GrantPrivileges>;
  readonly names: PostgresNames;
}

const words = {
  authorization: keyword("AUTHORIZATION"),
  create: keyword("CREATE"),
  grant: keyword("GRANT"),
  ifNotExists: phrase("IF NOT EXISTS"),
  schema: keyword("SCHEMA"),
};

/** What follows the elements read: any other `CREATE` or `GRANT` is not a schema element. */
const otherElements: readonly (readonly [Codec<void>, string])[] = [
  [words.create, "a schema element other than CREATE TABLE, VIEW, INDEX, SEQUENCE and TRIGGER"],
  [words.grant, "a schema element"],
];

/** Builds `CREATE SCHEMA` with its role and elements. */
export const createSchemaRule = (rules: CreateSchemaRules): Codec<CreateSchema> => {
  const { names } = rules;
  const readElement = (state: Reader) =>
    Effect.gen(function* (): Effect.fn.Return<SchemaElement | undefined, ParseError> {
      return (
        (yield* take(state, rules.createTable))?.value ??
        (yield* take(state, rules.createView))?.value ??
        (yield* take(state, rules.createIndex))?.value ??
        (yield* take(state, rules.createSequence))?.value ??
        (yield* take(state, rules.createTrigger))?.value ??
        (yield* take(state, rules.grantPrivileges))?.value
      );
    });
  const encodeElement = (element: SchemaElement): Effect.Effect<string, EncodeError> => {
    switch (element._tag) {
      case "CreateIndex":
        return rules.createIndex.encode(element);
      case "CreateSequence":
        return rules.createSequence.encode(element);
      case "CreateTable":
        return rules.createTable.encode(element);
      case "CreateTrigger":
        return rules.createTrigger.encode(element);
      case "CreateView":
        return rules.createView.encode(element);
      case "GrantPrivileges":
        return rules.grantPrivileges.encode(element);
    }
  };
  return located(
    "CreateSchema",
    make<CreateSchema>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.schema)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE SCHEMA"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          let name: string | undefined;
          let authorization: string | undefined;
          if ((yield* take(state, words.authorization)) !== undefined) {
            authorization = yield* roleSpec(names, state);
          } else {
            name = yield* need(state, names.columnId);
            if ((yield* take(state, words.authorization)) !== undefined) {
              authorization = yield* roleSpec(names, state);
            }
          }
          const elements: SchemaElement[] = [];
          const first = state.cursor;
          while (true) {
            const element = yield* readElement(state);
            if (element === undefined) {
              break;
            }
            elements.push(element);
          }
          yield* rejectForms(state, otherElements);
          if (ifNotExists && elements.length > 0) {
            return yield* rejectAt(first, "CREATE SCHEMA IF NOT EXISTS without schema elements");
          }
          return finish(state, {
            _tag: "CreateSchema" as const,
            ...(authorization === undefined ? {} : { authorization }),
            ...(elements.length === 0 ? {} : { elements }),
            ifNotExists,
            ...(name === undefined ? {} : { name }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.name === undefined && value.authorization === undefined) {
            return yield* encodeError("CREATE SCHEMA needs a name or AUTHORIZATION");
          }
          if (value.ifNotExists === true && (value.elements?.length ?? 0) > 0) {
            return yield* encodeError("CREATE SCHEMA IF NOT EXISTS cannot have schema elements");
          }
          const parts = [`CREATE SCHEMA${value.ifNotExists === true ? " IF NOT EXISTS" : ""}`];
          if (value.name !== undefined) {
            parts.push(yield* names.columnId.encode(value.name));
          }
          if (value.authorization !== undefined) {
            parts.push(`AUTHORIZATION ${yield* encodeRole(names, value.authorization)}`);
          }
          for (const element of value.elements ?? []) {
            parts.push(yield* encodeElement(element));
          }
          return parts.join(" ");
        }),
    }),
  );
};
