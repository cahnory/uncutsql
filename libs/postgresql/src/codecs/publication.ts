// `CREATE PUBLICATION`, `ALTER PUBLICATION` and `DROP PUBLICATION` (ADR 0073 Decision 11.1). The
// parameters are a closed set the parser checks as PostgreSQL's `parse_publication_options` does;
// the row filters are read by the dialect's own expression codec.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, Cursor } from "@uncutsql/codec";

import { parseBool } from "../model/storage-parameters.ts";
import { encodeRole, roleSpec } from "./alter-table.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import { rejectAt } from "./expression/members.ts";
import type { Expression } from "./expression/types.ts";
import { keyword, numberValue, operator, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/** The actions a publication publishes, in the order PostgreSQL lists them. */
export type PublishAction = "delete" | "insert" | "truncate" | "update";

/** `WITH (…)` and `SET (…)`: the parameters written, each at most once. */
export interface PublicationParameters {
  /** `publish_generated_columns`. */
  readonly generatedColumns?: "none" | "stored";
  /** `publish`, deduplicated and in PostgreSQL's order; empty for `publish = ''`. */
  readonly publish?: readonly PublishAction[];
  /** `publish_via_partition_root`; written without a value it is `true`. */
  readonly viaRoot?: boolean;
}

/** `TABLE [ONLY] t [*] [(columns)] [WHERE (expression)]`; `*` is the default and is not kept. */
export interface PublicationTable {
  readonly _tag: "PublicationTable";
  /** The column list as written; absent without one. */
  readonly columns?: readonly string[];
  readonly only?: true;
  readonly schema?: string;
  readonly table: string;
  /** The row filter, without its parentheses. */
  readonly where?: Expression;
}

/** `TABLES IN SCHEMA name | CURRENT_SCHEMA`. */
export interface PublicationSchema {
  readonly _tag: "PublicationSchema";
  /** `CURRENT_SCHEMA`: `schema` is absent. */
  readonly current?: true;
  readonly schema?: string;
}

export type PublicationObject = PublicationSchema | PublicationTable;

/** `CREATE PUBLICATION name [FOR ALL TABLES | FOR object, …] [WITH (…)]`. */
export interface CreatePublication {
  readonly _tag: "CreatePublication";
  readonly allTables?: true;
  readonly name: string;
  /** Absent without `FOR TABLE` or `FOR TABLES IN SCHEMA`; never empty. */
  readonly objects?: readonly PublicationObject[];
  readonly parameters?: PublicationParameters;
}

/** `ALTER PUBLICATION name ADD | SET | DROP object, …`; `DROP` objects have no list nor filter. */
export interface AlterPublicationObjects {
  readonly _tag: "AlterPublicationObjects";
  readonly action: "ADD" | "DROP" | "SET";
  readonly name: string;
  readonly objects: readonly PublicationObject[];
}

/** `ALTER PUBLICATION name SET (…)`. */
export interface AlterPublicationParameters {
  readonly _tag: "AlterPublicationParameters";
  readonly name: string;
  readonly parameters: PublicationParameters;
}

/** `ALTER PUBLICATION name OWNER TO role`. */
export interface AlterPublicationOwner {
  readonly _tag: "AlterPublicationOwner";
  readonly name: string;
  readonly role: string;
}

/** `ALTER PUBLICATION name RENAME TO new`. */
export interface AlterPublicationRename {
  readonly _tag: "AlterPublicationRename";
  readonly name: string;
  readonly to: string;
}

export type AlterPublication =
  | AlterPublicationObjects
  | AlterPublicationOwner
  | AlterPublicationParameters
  | AlterPublicationRename;

/** `DROP PUBLICATION [IF EXISTS] name, … [CASCADE | RESTRICT]`; `RESTRICT` is read and not kept. */
export interface DropPublication {
  readonly _tag: "DropPublication";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly names: readonly string[];
}

/** PostgreSQL's messages (`parse_publication_options`, publicationcmds.c), SQLSTATE 42601. */
const publicationMessages = {
  columnListDrop: "column list must not be specified in ALTER PUBLICATION ... DROP",
  generated: (value: string) =>
    `invalid value for publication parameter "publish_generated_columns": ${JSON.stringify(value)}. Valid values are "none" and "stored".`,
  listSyntax: `invalid list syntax in parameter "publish"`,
  needsBoolean: (name: string) => `${name} requires a Boolean value`,
  needsParameter: (name: string) => `${name} requires a parameter`,
  publish: (value: string) =>
    `unrecognized value for publication option "publish": ${JSON.stringify(value)}`,
  redundant: "conflicting or redundant options",
  unknown: (name: string) => `unrecognized publication parameter: ${JSON.stringify(name)}`,
  whereDrop: "cannot use a WHERE clause when removing a table from a publication",
};

const publishActions: readonly PublishAction[] = ["insert", "update", "delete", "truncate"];

const words = {
  add: keyword("ADD"),
  all: keyword("ALL"),
  alter: keyword("ALTER"),
  create: keyword("CREATE"),
  currentSchema: keyword("CURRENT_SCHEMA"),
  drop: keyword("DROP"),
  for: keyword("FOR"),
  ifExists: phrase("IF EXISTS"),
  only: keyword("ONLY"),
  ownerTo: phrase("OWNER TO"),
  publication: keyword("PUBLICATION"),
  renameTo: phrase("RENAME TO"),
  set: keyword("SET"),
  table: keyword("TABLE"),
  tables: keyword("TABLES"),
  tablesInSchema: phrase("TABLES IN SCHEMA"),
  where: keyword("WHERE"),
  with: keyword("WITH"),
};
const star = operator("*");
const equals = operator("=");

/** The value of a parameter: a string, a number or a word, as text. */
const takeValue = (names: PostgresNames, state: ReturnType<typeof reader>) =>
  Effect.gen(function* () {
    const quoted = yield* take(state, stringValue);
    if (quoted !== undefined) {
      return quoted.value;
    }
    const number = yield* take(state, numberValue);
    return number !== undefined ? number.value : yield* need(state, names.columnLabel);
  });

const decodeParameters = (names: PostgresNames, state: ReturnType<typeof reader>) =>
  Effect.gen(function* () {
    yield* need(state, openParen);
    let generatedColumns: "none" | "stored" | undefined;
    let publish: PublishAction[] | undefined;
    let viaRoot: boolean | undefined;
    do {
      const at: Cursor = state.cursor;
      const name = yield* need(state, names.columnLabel);
      const value =
        (yield* take(state, equals)) === undefined ? undefined : yield* takeValue(names, state);
      switch (name) {
        case "publish": {
          if (publish !== undefined) {
            return yield* rejectAt(at, publicationMessages.redundant);
          }
          if (value === undefined) {
            return yield* rejectAt(at, publicationMessages.needsParameter(name));
          }
          const parts = value.split(",").map((part) => part.trim().toLowerCase());
          if (value.trim() === "") {
            parts.length = 0;
          } else if (parts.some((part) => part === "" || /[\s"]/.test(part))) {
            return yield* rejectAt(at, publicationMessages.listSyntax);
          }
          const found = new Set<string>();
          for (const part of parts) {
            if (!publishActions.includes(part as PublishAction)) {
              return yield* rejectAt(at, publicationMessages.publish(part));
            }
            found.add(part);
          }
          publish = publishActions.filter((action) => found.has(action));
          break;
        }
        case "publish_via_partition_root": {
          if (viaRoot !== undefined) {
            return yield* rejectAt(at, publicationMessages.redundant);
          }
          viaRoot = value === undefined ? true : parseBool(value);
          if (viaRoot === undefined) {
            return yield* rejectAt(at, publicationMessages.needsBoolean(name));
          }
          break;
        }
        case "publish_generated_columns": {
          if (generatedColumns !== undefined) {
            return yield* rejectAt(at, publicationMessages.redundant);
          }
          if (value === undefined) {
            return yield* rejectAt(at, publicationMessages.needsParameter(name));
          }
          const lower = value.toLowerCase();
          if (lower !== "none" && lower !== "stored") {
            return yield* rejectAt(at, publicationMessages.generated(value));
          }
          generatedColumns = lower;
          break;
        }
        default:
          return yield* rejectAt(at, publicationMessages.unknown(name));
      }
    } while ((yield* take(state, comma)) !== undefined);
    yield* need(state, closeParen);
    return {
      ...(generatedColumns === undefined ? {} : { generatedColumns }),
      ...(publish === undefined ? {} : { publish }),
      ...(viaRoot === undefined ? {} : { viaRoot }),
    } satisfies PublicationParameters;
  });

const encodeParameters = (
  value: PublicationParameters,
): Effect.Effect<string, import("@uncutsql/codec").EncodeError> =>
  Effect.gen(function* () {
    const parts: string[] = [];
    if (value.publish !== undefined) {
      const unknown = value.publish.find((action) => !publishActions.includes(action));
      if (unknown !== undefined) {
        return yield* encodeError(`A publication publishes insert, update, delete or truncate`);
      }
      parts.push(`publish = ${yield* stringValue.encode(value.publish.join(", "))}`);
    }
    if (value.viaRoot !== undefined) {
      parts.push(`publish_via_partition_root = ${value.viaRoot ? "true" : "false"}`);
    }
    if (value.generatedColumns !== undefined) {
      if (value.generatedColumns !== "none" && value.generatedColumns !== "stored") {
        return yield* encodeError("publish_generated_columns is none or stored");
      }
      parts.push(`publish_generated_columns = ${value.generatedColumns}`);
    }
    if (parts.length === 0) {
      return yield* encodeError("A publication's parameters are omitted when empty");
    }
    return `(${parts.join(", ")})`;
  });

/** Reads `object, …` after `FOR`, `ADD`, `SET` or `DROP`. */
const decodeObjects = (
  names: PostgresNames,
  expression: Codec<Expression>,
  state: ReturnType<typeof reader>,
) =>
  Effect.gen(function* () {
    const objects: PublicationObject[] = [];
    let kind: "schema" | "table" | undefined;
    do {
      const at: Cursor = state.cursor;
      if ((yield* take(state, words.tablesInSchema)) !== undefined) {
        kind = "schema";
      } else if ((yield* take(state, words.table)) !== undefined) {
        kind = "table";
      } else if (kind === undefined) {
        return yield* rejectAt(at, "TABLE or TABLES IN SCHEMA");
      }
      if (kind === "schema") {
        if ((yield* take(state, words.currentSchema)) !== undefined) {
          objects.push({ _tag: "PublicationSchema", current: true });
        } else {
          objects.push({ _tag: "PublicationSchema", schema: yield* need(state, names.columnId) });
        }
        continue;
      }
      const only = (yield* take(state, words.only)) !== undefined;
      const relation = yield* decodeQualifiedName(names, state);
      if (!only) {
        yield* take(state, star);
      }
      let columns: string[] | undefined;
      if ((yield* take(state, openParen)) !== undefined) {
        columns = [];
        do {
          columns.push(yield* need(state, names.columnId));
        } while ((yield* take(state, comma)) !== undefined);
        yield* need(state, closeParen);
      }
      let where: Expression | undefined;
      if ((yield* take(state, words.where)) !== undefined) {
        yield* need(state, openParen);
        where = yield* need(state, expression);
        yield* need(state, closeParen);
      }
      objects.push({
        _tag: "PublicationTable",
        ...(columns === undefined ? {} : { columns }),
        ...(only ? { only: true as const } : {}),
        ...(relation.schema === undefined ? {} : { schema: relation.schema }),
        table: relation.name,
        ...(where === undefined ? {} : { where }),
      });
    } while ((yield* take(state, comma)) !== undefined);
    return objects;
  });

const encodeObjects = (
  names: PostgresNames,
  expression: Codec<Expression>,
  objects: readonly PublicationObject[],
): Effect.Effect<string, import("@uncutsql/codec").EncodeError> =>
  Effect.gen(function* () {
    if (objects.length === 0) {
      return yield* encodeError("A publication names at least one table or schema");
    }
    const parts: string[] = [];
    let previous: PublicationObject["_tag"] | undefined;
    for (const item of objects) {
      // A bare name continues the list of the item before it: a table, or a schema.
      const lead =
        previous === item._tag
          ? ""
          : item._tag === "PublicationSchema"
            ? "TABLES IN SCHEMA "
            : "TABLE ";
      previous = item._tag;
      if (item._tag === "PublicationSchema") {
        parts.push(
          `${lead}${
            item.current === true
              ? "CURRENT_SCHEMA"
              : yield* names.columnId.encode(item.schema ?? "")
          }`,
        );
        continue;
      }
      let text = `${lead}${item.only === true ? "ONLY " : ""}${yield* encodeQualifiedName(names, {
        name: item.table,
        ...(item.schema === undefined ? {} : { schema: item.schema }),
      })}`;
      if (item.columns !== undefined) {
        if (item.columns.length === 0) {
          return yield* encodeError("A publication column list names at least one column");
        }
        const columns: string[] = [];
        for (const column of item.columns) {
          columns.push(yield* names.columnId.encode(column));
        }
        text += ` (${columns.join(", ")})`;
      }
      if (item.where !== undefined) {
        text += ` WHERE (${yield* expression.encode(item.where)})`;
      }
      parts.push(text);
    }
    return parts.join(", ");
  });

/** Builds `CREATE PUBLICATION`. */
export const createPublicationRule = (
  names: PostgresNames,
  expression: Codec<Expression>,
): Codec<CreatePublication> =>
  located(
    "CreatePublication",
    make<CreatePublication>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.publication)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE PUBLICATION"));
          }
          const name = yield* need(state, names.columnId);
          let allTables = false;
          let objects: readonly PublicationObject[] | undefined;
          if ((yield* take(state, words.for)) !== undefined) {
            if ((yield* take(state, words.all)) !== undefined) {
              yield* need(state, words.tables);
              allTables = true;
            } else {
              objects = yield* decodeObjects(names, expression, state);
            }
          }
          let parameters: PublicationParameters | undefined;
          if ((yield* take(state, words.with)) !== undefined) {
            parameters = yield* decodeParameters(names, state);
          }
          return finish(state, {
            _tag: "CreatePublication" as const,
            ...(allTables ? { allTables: true as const } : {}),
            name,
            ...(objects === undefined ? {} : { objects }),
            ...(parameters === undefined ? {} : { parameters }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.allTables !== undefined && value.allTables !== true) {
            return yield* encodeError("A publication's allTables flag is true when present");
          }
          if (value.allTables === true && value.objects !== undefined) {
            return yield* encodeError("FOR ALL TABLES names no table or schema");
          }
          const parts = [`CREATE PUBLICATION ${yield* names.columnId.encode(value.name)}`];
          if (value.allTables === true) {
            parts.push("FOR ALL TABLES");
          } else if (value.objects !== undefined) {
            parts.push(`FOR ${yield* encodeObjects(names, expression, value.objects)}`);
          }
          if (value.parameters !== undefined) {
            parts.push(`WITH ${yield* encodeParameters(value.parameters)}`);
          }
          return parts.join(" ");
        }),
    }),
  );

/** Builds `ALTER PUBLICATION`. */
export const alterPublicationRule = (
  names: PostgresNames,
  expression: Codec<Expression>,
): Codec<AlterPublication> =>
  located(
    "AlterPublication",
    make<AlterPublication>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.publication)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER PUBLICATION"));
          }
          const name = yield* need(state, names.columnId);
          for (const [word, action] of [
            [words.add, "ADD"],
            [words.drop, "DROP"],
          ] as const) {
            if ((yield* take(state, word)) !== undefined) {
              return yield* objectsOf(names, expression, state, name, action);
            }
          }
          if ((yield* take(state, words.set)) !== undefined) {
            if (yield* peek(state, openParen)) {
              const parameters = yield* decodeParameters(names, state);
              return finish(state, {
                _tag: "AlterPublicationParameters" as const,
                name,
                parameters,
              });
            }
            return yield* objectsOf(names, expression, state, name, "SET");
          }
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, { _tag: "AlterPublicationOwner" as const, name, role });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterPublicationRename" as const,
              name,
              to: yield* need(state, names.columnId),
            });
          }
          return yield* rejectAt(state.cursor, "ADD, SET, DROP, OWNER TO or RENAME TO");
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const head = `ALTER PUBLICATION ${yield* names.columnId.encode(value.name)}`;
          switch (value._tag) {
            case "AlterPublicationObjects": {
              if (!["ADD", "DROP", "SET"].includes(value.action)) {
                return yield* encodeError("A publication change is ADD, SET or DROP");
              }
              if (
                value.action === "DROP" &&
                value.objects.some(
                  (item) =>
                    item._tag === "PublicationTable" &&
                    (item.columns !== undefined || item.where !== undefined),
                )
              ) {
                return yield* encodeError(publicationMessages.columnListDrop);
              }
              return `${head} ${value.action} ${yield* encodeObjects(names, expression, value.objects)}`;
            }
            case "AlterPublicationParameters":
              return `${head} SET ${yield* encodeParameters(value.parameters)}`;
            case "AlterPublicationOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterPublicationRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.to)}`;
          }
        }),
    }),
  );

const objectsOf = (
  names: PostgresNames,
  expression: Codec<Expression>,
  state: ReturnType<typeof reader>,
  name: string,
  action: "ADD" | "DROP" | "SET",
) =>
  Effect.gen(function* () {
    const at: Cursor = state.cursor;
    const objects = yield* decodeObjects(names, expression, state);
    if (action === "DROP") {
      for (const item of objects) {
        if (item._tag === "PublicationTable" && item.columns !== undefined) {
          return yield* rejectAt(at, publicationMessages.columnListDrop);
        }
        if (item._tag === "PublicationTable" && item.where !== undefined) {
          return yield* rejectAt(at, publicationMessages.whereDrop);
        }
      }
    }
    return finish(state, { _tag: "AlterPublicationObjects" as const, action, name, objects });
  });

/** Builds `DROP PUBLICATION`. */
export const dropPublicationRule = (names: PostgresNames): Codec<DropPublication> =>
  located(
    "DropPublication",
    make<DropPublication>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.drop)) === undefined ||
            (yield* take(state, words.publication)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "DROP PUBLICATION"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const listed: string[] = [];
          do {
            listed.push(yield* need(state, names.columnId));
          } while ((yield* take(state, comma)) !== undefined);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropPublication" as const,
            ...behavior,
            ...(ifExists ? { ifExists: true as const } : {}),
            names: listed,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.ifExists !== undefined && value.ifExists !== true) {
            return yield* encodeError("A publication drop's ifExists flag is true when present");
          }
          if (value.cascade !== undefined && value.cascade !== true) {
            return yield* encodeError("A publication drop's cascade flag is true when present");
          }
          if (value.names.length === 0) {
            return yield* encodeError("DROP PUBLICATION names at least one publication");
          }
          const written: string[] = [];
          for (const item of value.names) {
            written.push(yield* names.columnId.encode(item));
          }
          return `DROP PUBLICATION ${value.ifExists === true ? "IF EXISTS " : ""}${written.join(", ")}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
