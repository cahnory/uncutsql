import { Effect } from "effect";

import { encodeError, located, make } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import {
  decodeQualifiedName,
  encodeQualifiedName,
  finish,
  need,
  phrase,
  reader,
  take,
  takeDropBehavior,
} from "./create-table/clauses.ts";
import type { QualifiedName } from "./create-table/clauses.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

export interface CreateAccessMethod {
  readonly _tag: "CreateAccessMethod";
  readonly handler: QualifiedName;
  readonly kind: "index" | "table";
  readonly name: string;
}

export interface DropAccessMethod {
  readonly _tag: "DropAccessMethod";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly name: string;
}

const create = phrase("CREATE ACCESS METHOD");
const drop = phrase("DROP ACCESS METHOD");
const type = keyword("TYPE");
const index = keyword("INDEX");
const table = keyword("TABLE");
const handler = keyword("HANDLER");
const ifExists = phrase("IF EXISTS");

export const createAccessMethodRule = (names: PostgresNames): Codec<CreateAccessMethod> =>
  located(
    "CreateAccessMethod",
    make<CreateAccessMethod>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* need(state, create);
          const name = yield* need(state, names.columnId);
          yield* need(state, type);
          const isIndex = (yield* take(state, index)) !== undefined;
          if (!isIndex) {
            yield* need(state, table);
          }
          yield* need(state, handler);
          return finish(state, {
            _tag: "CreateAccessMethod" as const,
            handler: yield* decodeQualifiedName(names, state),
            kind: isIndex ? ("index" as const) : ("table" as const),
            name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.kind !== "index" && value.kind !== "table") {
            return yield* encodeError("An access method is of type INDEX or TABLE");
          }
          return `CREATE ACCESS METHOD ${yield* names.columnId.encode(value.name)} TYPE ${value.kind.toUpperCase()} HANDLER ${yield* encodeQualifiedName(names, value.handler)}`;
        }),
    }),
  );

export const dropAccessMethodRule = (names: PostgresNames): Codec<DropAccessMethod> =>
  located(
    "DropAccessMethod",
    make<DropAccessMethod>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          yield* need(state, drop);
          const optional = (yield* take(state, ifExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          return finish(state, {
            _tag: "DropAccessMethod" as const,
            ...(yield* takeDropBehavior(state)),
            ...(optional ? { ifExists: true as const } : {}),
            name,
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            (value.ifExists !== undefined && value.ifExists !== true) ||
            (value.cascade !== undefined && value.cascade !== true)
          ) {
            return yield* encodeError("An access method drop's flags are true when present");
          }
          return `DROP ACCESS METHOD ${value.ifExists === true ? "IF EXISTS " : ""}${yield* names.columnId.encode(value.name)}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
