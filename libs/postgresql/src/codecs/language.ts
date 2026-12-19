// `CREATE LANGUAGE`, `ALTER LANGUAGE` and `DROP LANGUAGE` (ADR 0073 Decision 6.1), as PostgreSQL 18's
// `CreatePLangStmt` and the object forms of `ALTER` and `DROP` read them. `TRUSTED` and `PROCEDURAL`
// are kept as written; the handler names may be qualified.
import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec } from "@uncutsql/codec";

import { encodeRole, roleSpec } from "./alter-table.ts";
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
import { rejectAt } from "./expression/members.ts";
import { keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";

/**
 * `CREATE [OR REPLACE] [TRUSTED] [PROCEDURAL] LANGUAGE name [HANDLER h [INLINE i] [VALIDATOR v | NO
 * VALIDATOR]]`. `INLINE` and `VALIDATOR` need `HANDLER`.
 */
export interface CreateLanguage {
  readonly _tag: "CreateLanguage";
  readonly handler?: QualifiedName;
  readonly inline?: QualifiedName;
  readonly name: string;
  /** `NO VALIDATOR`, which `validator` excludes. */
  readonly noValidator?: true;
  readonly orReplace?: true;
  readonly procedural?: true;
  readonly trusted?: true;
  readonly validator?: QualifiedName;
}

/** `ALTER [PROCEDURAL] LANGUAGE name OWNER TO role`: a folded name or `CURRENT_ROLE` and the like. */
export interface AlterLanguageOwner {
  readonly _tag: "AlterLanguageOwner";
  readonly name: string;
  readonly procedural?: true;
  readonly role: string;
}

/** `ALTER [PROCEDURAL] LANGUAGE name RENAME TO new`. */
export interface AlterLanguageRename {
  readonly _tag: "AlterLanguageRename";
  readonly name: string;
  readonly procedural?: true;
  readonly to: string;
}

export type AlterLanguage = AlterLanguageOwner | AlterLanguageRename;

/** `DROP [PROCEDURAL] LANGUAGE [IF EXISTS] name [CASCADE | RESTRICT]`; `RESTRICT` is read and not kept. */
export interface DropLanguage {
  readonly _tag: "DropLanguage";
  readonly cascade?: true;
  readonly ifExists?: true;
  readonly name: string;
  readonly procedural?: true;
}

const words = {
  alter: keyword("ALTER"),
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  handler: keyword("HANDLER"),
  ifExists: phrase("IF EXISTS"),
  inline: keyword("INLINE"),
  language: keyword("LANGUAGE"),
  noValidator: phrase("NO VALIDATOR"),
  orReplace: phrase("OR REPLACE"),
  ownerTo: phrase("OWNER TO"),
  procedural: keyword("PROCEDURAL"),
  renameTo: phrase("RENAME TO"),
  trusted: keyword("TRUSTED"),
  validator: keyword("VALIDATOR"),
};

const flag = <K extends string>(key: K, on: boolean): { readonly [P in K]?: true } =>
  (on ? { [key]: true } : {}) as { readonly [P in K]?: true };

/** Whether a boolean flag of a node is absent or `true`. */
const isFlag = (value: unknown): boolean => value === undefined || value === true;

/** Builds `CREATE LANGUAGE`. */
export const createLanguageRule = (names: PostgresNames): Codec<CreateLanguage> =>
  located(
    "CreateLanguage",
    make<CreateLanguage>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.create)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE LANGUAGE"));
          }
          const orReplace = (yield* take(state, words.orReplace)) !== undefined;
          const trusted = (yield* take(state, words.trusted)) !== undefined;
          const procedural = (yield* take(state, words.procedural)) !== undefined;
          if ((yield* take(state, words.language)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "CREATE LANGUAGE"));
          }
          const name = yield* need(state, names.columnId);
          let handler: QualifiedName | undefined;
          let inline: QualifiedName | undefined;
          let validator: QualifiedName | undefined;
          let noValidator = false;
          if ((yield* take(state, words.handler)) !== undefined) {
            handler = yield* decodeQualifiedName(names, state);
            if ((yield* take(state, words.inline)) !== undefined) {
              inline = yield* decodeQualifiedName(names, state);
            }
            if ((yield* take(state, words.validator)) !== undefined) {
              validator = yield* decodeQualifiedName(names, state);
            } else {
              noValidator = (yield* take(state, words.noValidator)) !== undefined;
            }
          }
          return finish(state, {
            _tag: "CreateLanguage" as const,
            ...(handler === undefined ? {} : { handler }),
            ...(inline === undefined ? {} : { inline }),
            name,
            ...flag("noValidator", noValidator),
            ...flag("orReplace", orReplace),
            ...flag("procedural", procedural),
            ...flag("trusted", trusted),
            ...(validator === undefined ? {} : { validator }),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (
            !isFlag(value.orReplace) ||
            !isFlag(value.trusted) ||
            !isFlag(value.procedural) ||
            !isFlag(value.noValidator)
          ) {
            return yield* encodeError("A language's flags are true when present");
          }
          if (
            value.handler === undefined &&
            (value.inline !== undefined ||
              value.validator !== undefined ||
              value.noValidator !== undefined)
          ) {
            return yield* encodeError("A language with INLINE or VALIDATOR names a HANDLER");
          }
          if (value.validator !== undefined && value.noValidator !== undefined) {
            return yield* encodeError("A language names a validator or NO VALIDATOR, not both");
          }
          const parts = [
            `CREATE${value.orReplace === true ? " OR REPLACE" : ""}${value.trusted === true ? " TRUSTED" : ""}${value.procedural === true ? " PROCEDURAL" : ""} LANGUAGE ${yield* names.columnId.encode(value.name)}`,
          ];
          if (value.handler !== undefined) {
            parts.push(`HANDLER ${yield* encodeQualifiedName(names, value.handler)}`);
          }
          if (value.inline !== undefined) {
            parts.push(`INLINE ${yield* encodeQualifiedName(names, value.inline)}`);
          }
          if (value.validator !== undefined) {
            parts.push(`VALIDATOR ${yield* encodeQualifiedName(names, value.validator)}`);
          }
          if (value.noValidator !== undefined) {
            parts.push("NO VALIDATOR");
          }
          return parts.join(" ");
        }),
    }),
  );

/** Builds `ALTER LANGUAGE`. */
export const alterLanguageRule = (names: PostgresNames): Codec<AlterLanguage> =>
  located(
    "AlterLanguage",
    make<AlterLanguage>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.alter)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER LANGUAGE"));
          }
          const procedural = (yield* take(state, words.procedural)) !== undefined;
          if ((yield* take(state, words.language)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "ALTER LANGUAGE"));
          }
          const name = yield* need(state, names.columnId);
          if ((yield* take(state, words.ownerTo)) !== undefined) {
            const role = yield* roleSpec(names, state);
            return finish(state, {
              _tag: "AlterLanguageOwner" as const,
              name,
              ...flag("procedural", procedural),
              role,
            });
          }
          if ((yield* take(state, words.renameTo)) !== undefined) {
            return finish(state, {
              _tag: "AlterLanguageRename" as const,
              name,
              ...flag("procedural", procedural),
              to: yield* need(state, names.columnId),
            });
          }
          return yield* rejectAt(state.cursor, "OWNER TO or RENAME TO");
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!isFlag(value.procedural)) {
            return yield* encodeError("A language's procedural flag is true when present");
          }
          const head = `ALTER${value.procedural === true ? " PROCEDURAL" : ""} LANGUAGE ${yield* names.columnId.encode(value.name)}`;
          switch (value._tag) {
            case "AlterLanguageOwner":
              return `${head} OWNER TO ${yield* encodeRole(names, value.role)}`;
            case "AlterLanguageRename":
              return `${head} RENAME TO ${yield* names.columnId.encode(value.to)}`;
          }
        }),
    }),
  );

/** Builds `DROP LANGUAGE`. */
export const dropLanguageRule = (names: PostgresNames): Codec<DropLanguage> =>
  located(
    "DropLanguage",
    make<DropLanguage>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.drop)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP LANGUAGE"));
          }
          const procedural = (yield* take(state, words.procedural)) !== undefined;
          if ((yield* take(state, words.language)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "DROP LANGUAGE"));
          }
          const ifExists = (yield* take(state, words.ifExists)) !== undefined;
          const name = yield* need(state, names.columnId);
          const behavior = yield* takeDropBehavior(state);
          return finish(state, {
            _tag: "DropLanguage" as const,
            ...behavior,
            ...flag("ifExists", ifExists),
            name,
            ...flag("procedural", procedural),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (!isFlag(value.ifExists) || !isFlag(value.cascade) || !isFlag(value.procedural)) {
            return yield* encodeError("A language drop's flags are true when present");
          }
          return `DROP${value.procedural === true ? " PROCEDURAL" : ""} LANGUAGE ${value.ifExists === true ? "IF EXISTS " : ""}${yield* names.columnId.encode(value.name)}${value.cascade === true ? " CASCADE" : ""}`;
        }),
    }),
  );
