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
} from "./create-table/clauses.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { encodeCreateOptions, takeCreateOptions } from "./options.ts";
import type { CreateOption } from "./options.ts";

/**
 * `IMPORT FOREIGN SCHEMA remote [LIMIT TO (t, …) | EXCEPT (t, …)] FROM SERVER s INTO local
 * [OPTIONS (…)]` (ADR 0073 Decision 10). It parses and its names are checked; replay refuses it
 * with `OpaqueStatement`, as the tables it creates are decided by the remote server.
 */
export interface ImportForeignSchema {
  readonly _tag: "ImportForeignSchema";
  /** `LIMIT TO` or `EXCEPT`, with the tables it lists. */
  readonly filter?: {
    readonly kind: "EXCEPT" | "LIMIT TO";
    readonly tables: readonly { readonly name: string; readonly schema?: string }[];
  };
  /** The local schema, after `INTO`. */
  readonly into: string;
  readonly options?: readonly CreateOption[];
  /** The remote schema. */
  readonly remote: string;
  readonly server: string;
}

const words = {
  except: keyword("EXCEPT"),
  foreign: keyword("FOREIGN"),
  from: keyword("FROM"),
  import: keyword("IMPORT"),
  into: keyword("INTO"),
  limitTo: phrase("LIMIT TO"),
  schema: keyword("SCHEMA"),
  server: keyword("SERVER"),
};

/** Builds `IMPORT FOREIGN SCHEMA`. */
export const importForeignSchemaRule = (names: PostgresNames): Codec<ImportForeignSchema> =>
  located(
    "ImportForeignSchema",
    make<ImportForeignSchema>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.import)) === undefined ||
            (yield* take(state, words.foreign)) === undefined ||
            (yield* take(state, words.schema)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "IMPORT FOREIGN SCHEMA"));
          }
          const remote = yield* need(state, names.columnId);
          const kind =
            (yield* take(state, words.limitTo)) !== undefined
              ? ("LIMIT TO" as const)
              : (yield* take(state, words.except)) !== undefined
                ? ("EXCEPT" as const)
                : undefined;
          let filter: ImportForeignSchema["filter"];
          if (kind !== undefined) {
            yield* need(state, openParen);
            const tables = [yield* decodeQualifiedName(names, state)];
            while ((yield* take(state, comma)) !== undefined) {
              tables.push(yield* decodeQualifiedName(names, state));
            }
            yield* need(state, closeParen);
            filter = { kind, tables };
          }
          yield* need(state, words.from);
          yield* need(state, words.server);
          const server = yield* need(state, names.columnId);
          yield* need(state, words.into);
          const into = yield* need(state, names.columnId);
          const options = yield* takeCreateOptions(names, state);
          return finish(state, {
            _tag: "ImportForeignSchema" as const,
            ...(filter === undefined ? {} : { filter }),
            into,
            ...(options === undefined ? {} : { options }),
            remote,
            server,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const parts = [`IMPORT FOREIGN SCHEMA ${yield* names.columnId.encode(value.remote)}`];
          if (value.filter !== undefined) {
            if (
              (value.filter.kind !== "LIMIT TO" && value.filter.kind !== "EXCEPT") ||
              !Array.isArray(value.filter.tables) ||
              value.filter.tables.length === 0
            ) {
              return yield* encodeError("LIMIT TO and EXCEPT list at least one table");
            }
            const tables = yield* Effect.forEach(value.filter.tables, (item) =>
              encodeQualifiedName(names, item),
            );
            parts.push(`${value.filter.kind} (${tables.join(", ")})`);
          }
          parts.push(
            `FROM SERVER ${yield* names.columnId.encode(value.server)}`,
            `INTO ${yield* names.columnId.encode(value.into)}`,
          );
          if (value.options !== undefined) {
            parts.push(yield* encodeCreateOptions(names, value.options));
          }
          return parts.join(" ");
        }),
    }),
  );
