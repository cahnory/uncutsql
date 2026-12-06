import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { encodeExtensionName, readExtensionName } from "./create-extension.ts";
import { functionType } from "./create-function.ts";
import { readArgument } from "./create-function.ts";
import {
  closeParen,
  comma,
  decodeQualifiedName,
  dot,
  encodeQualifiedName,
  finish,
  need,
  openParen,
  peek,
  phrase,
  reader,
  take,
} from "./create-table/clauses.ts";
import type { QualifiedName, Reader } from "./create-table/clauses.ts";
import { rejectAt, tokenStart } from "./expression/members.ts";
import { commentString, keyword } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

/** One argument of a function signature, as `pg_get_function_identity_arguments` writes it. */
export interface CommentArgument {
  readonly mode?: "IN" | "INOUT" | "VARIADIC";
  readonly name?: string;
  readonly type: TypeName;
}

type RelationKind = "INDEX" | "MATERIALIZED VIEW" | "SEQUENCE" | "TABLE" | "TYPE" | "VIEW";

/** The object a `COMMENT ON` names. `table` is the relation of a column, constraint or trigger. */
export type CommentTarget =
  | { readonly kind: "EXTENSION" | "SCHEMA"; readonly name: string }
  | { readonly kind: RelationKind; readonly name: string; readonly schema?: string }
  | {
      readonly column: string;
      readonly kind: "COLUMN";
      readonly schema?: string;
      readonly table: string;
    }
  | {
      readonly kind: "CONSTRAINT" | "TRIGGER";
      readonly name: string;
      readonly schema?: string;
      readonly table: string;
    }
  | {
      readonly arguments: readonly CommentArgument[];
      readonly kind: "FUNCTION";
      readonly name: string;
      readonly schema?: string;
    };

/**
 * `COMMENT ON target IS string | NULL` (ADR 0029 Decision 1, ADR 0036). `text` is the decoded
 * comment, absent for `IS NULL`, which removes the comment.
 */
export interface CommentOn {
  readonly _tag: "CommentOn";
  readonly target: CommentTarget;
  readonly text?: string;
}

/** The codecs COMMENT ON is built from. */
export interface CommentOnRules {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}

const words = {
  comment: keyword("COMMENT"),
  domain: keyword("DOMAIN"),
  in: keyword("IN"),
  inOut: phrase("IN OUT"),
  inout: keyword("INOUT"),
  is: keyword("IS"),
  null: keyword("NULL"),
  on: keyword("ON"),
  out: keyword("OUT"),
  variadic: keyword("VARIADIC"),
};

const supportedKinds = [
  "COLUMN",
  "CONSTRAINT",
  "EXTENSION",
  "FUNCTION",
  "INDEX",
  "MATERIALIZED VIEW",
  "SCHEMA",
  "SEQUENCE",
  "TABLE",
  "TRIGGER",
  "TYPE",
  "VIEW",
] as const;

const kindWords = supportedKinds.map((kind) => [kind, phrase(kind)] as const);

/** Every other kind PostgreSQL comments on. A longer phrase comes before its first word. */
const rejectedKinds = [
  "ACCESS METHOD",
  "AGGREGATE",
  "CAST",
  "COLLATION",
  "CONVERSION",
  "DATABASE",
  "DOMAIN",
  "EVENT TRIGGER",
  "FOREIGN DATA WRAPPER",
  "FOREIGN TABLE",
  "LANGUAGE",
  "LARGE OBJECT",
  "OPERATOR CLASS",
  "OPERATOR FAMILY",
  "OPERATOR",
  "POLICY",
  "PROCEDURAL LANGUAGE",
  "PROCEDURE",
  "PUBLICATION",
  "ROLE",
  "ROUTINE",
  "RULE",
  "SERVER",
  "STATISTICS",
  "SUBSCRIPTION",
  "TABLESPACE",
  "TEXT SEARCH CONFIGURATION",
  "TEXT SEARCH DICTIONARY",
  "TEXT SEARCH PARSER",
  "TEXT SEARCH TEMPLATE",
  "TRANSFORM",
].map((kind) => [kind, phrase(kind)] as const);

const notYet = (what: string): string => `supported syntax (${what} is not supported yet)`;

const emptyComment =
  "supported syntax (IS '' is not supported yet: write IS NULL to remove a comment)";

const missingArguments =
  "supported syntax (COMMENT ON FUNCTION without argument types is not supported yet: write the argument types)";

const expectedKind = `${supportedKinds.slice(0, -1).join(", ")} or ${supportedKinds.at(-1)}`;

const qualifiedName = (name: string, schema: string | undefined): QualifiedName =>
  schema === undefined ? { name } : { name, schema };

/** Builds `COMMENT ON`; the targets and strings outside ADR 0029 Decision 1 are rejected by name. */
export const commentOnRule = ({ names, typeName }: CommentOnRules): Codec<CommentOn> => {
  const argumentType = functionType(typeName, "argument");

  const decodeArgument = (state: Reader): Effect.Effect<CommentArgument, ParseError> =>
    Effect.gen(function* () {
      for (const [form, what] of [
        [words.inOut, "IN OUT"],
        [words.out, "OUT"],
      ] as const) {
        if (yield* peek(state, form)) {
          return yield* rejectAt(
            state.cursor,
            notYet(`an ${what} argument in a COMMENT ON FUNCTION signature`),
          );
        }
      }
      const mode =
        (yield* take(state, words.inout)) !== undefined
          ? ("INOUT" as const)
          : (yield* take(state, words.in)) !== undefined
            ? ("IN" as const)
            : (yield* take(state, words.variadic)) !== undefined
              ? ("VARIADIC" as const)
              : undefined;
      const { name, type } = yield* readArgument(state, names, argumentType);
      return {
        ...(mode === undefined ? {} : { mode }),
        ...(name === undefined ? {} : { name }),
        type,
      };
    });

  /** `relation.column` or `schema.relation.column`. */
  const decodeColumn = (state: Reader): Effect.Effect<CommentTarget, ParseError> =>
    Effect.gen(function* () {
      const parts = [yield* need(state, names.columnId)];
      yield* need(state, dot);
      parts.push(yield* need(state, names.columnLabel));
      if ((yield* take(state, dot)) !== undefined) {
        parts.push(yield* need(state, names.columnLabel));
        if (yield* peek(state, dot)) {
          return yield* rejectAt(state.cursor, notYet("a database-qualified column name"));
        }
      }
      const [column, table, schema] = parts.reverse() as [string, string, string?];
      return {
        column,
        kind: "COLUMN" as const,
        table,
        ...(schema === undefined ? {} : { schema }),
      };
    });

  const decodeNamed = (
    kind: Exclude<(typeof supportedKinds)[number], "COLUMN">,
    state: Reader,
  ): Effect.Effect<CommentTarget, ParseError> =>
    Effect.gen(function* () {
      switch (kind) {
        case "EXTENSION":
          return { kind, name: (yield* readExtensionName(names, state)).name };
        case "SCHEMA":
          return { kind, name: yield* need(state, names.columnId) };
        case "CONSTRAINT":
        case "TRIGGER": {
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          if (kind === "CONSTRAINT") {
            // `ON domain` alone names a table called domain.
            const probe: Reader = { cursor: state.cursor, nodes: [] };
            if (
              (yield* take(probe, words.domain)) !== undefined &&
              (yield* peek(probe, names.columnId))
            ) {
              return yield* rejectAt(state.cursor, notYet("COMMENT ON CONSTRAINT … ON DOMAIN"));
            }
          }
          const relation = yield* decodeQualifiedName(names, state);
          return {
            kind,
            name,
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
          };
        }
        case "FUNCTION": {
          const { name, schema } = yield* decodeQualifiedName(names, state);
          const at = yield* tokenStart(state.cursor);
          if ((yield* take(state, openParen)) === undefined) {
            return yield* rejectAt(at, missingArguments);
          }
          const parameters: CommentArgument[] = [];
          if ((yield* take(state, closeParen)) === undefined) {
            do {
              parameters.push(yield* decodeArgument(state));
            } while ((yield* take(state, comma)) !== undefined);
            yield* need(state, closeParen);
          }
          return {
            arguments: parameters,
            kind,
            name,
            ...(schema === undefined ? {} : { schema }),
          };
        }
        default: {
          const { name, schema } = yield* decodeQualifiedName(names, state);
          return { kind, name, ...(schema === undefined ? {} : { schema }) };
        }
      }
    });

  const decodeTarget = (state: Reader): Effect.Effect<CommentTarget, ParseError> =>
    Effect.gen(function* () {
      const at = yield* tokenStart(state.cursor);
      for (const [kind, codec] of rejectedKinds) {
        if (yield* peek(state, codec)) {
          return yield* rejectAt(at, notYet(`COMMENT ON ${kind}`));
        }
      }
      for (const [kind, codec] of kindWords) {
        if ((yield* take(state, codec)) !== undefined) {
          return yield* kind === "COLUMN" ? decodeColumn(state) : decodeNamed(kind, state);
        }
      }
      return yield* rejectAt(at, expectedKind);
    });

  const encodeArgument = (argument: CommentArgument): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const { mode, name } = argument;
      if (mode !== undefined && !["IN", "INOUT", "VARIADIC"].includes(mode)) {
        return yield* encodeError("A signature argument mode is IN, INOUT or VARIADIC");
      }
      return [
        ...(mode === undefined ? [] : [mode]),
        ...(name === undefined ? [] : [yield* names.columnId.encode(name)]),
        yield* argumentType.encode(argument.type),
      ].join(" ");
    });

  const encodeTarget = (target: CommentTarget): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (target?.kind) {
        case "EXTENSION":
          return yield* encodeExtensionName(names, { name: target.name });
        case "SCHEMA":
          return yield* names.columnId.encode(target.name);
        case "COLUMN": {
          const relation = yield* encodeQualifiedName(
            names,
            qualifiedName(target.table, target.schema),
          );
          return `${relation}.${yield* names.columnId.encode(target.column)}`;
        }
        case "CONSTRAINT":
        case "TRIGGER": {
          const name = yield* names.columnId.encode(target.name);
          const relation = yield* encodeQualifiedName(
            names,
            qualifiedName(target.table, target.schema),
          );
          return `${name} ON ${relation}`;
        }
        case "FUNCTION": {
          if (!Array.isArray(target.arguments)) {
            return yield* encodeError("COMMENT ON FUNCTION needs an argument list");
          }
          const name = yield* encodeQualifiedName(names, qualifiedName(target.name, target.schema));
          const parameters: string[] = [];
          for (const argument of target.arguments as readonly CommentArgument[]) {
            parameters.push(yield* encodeArgument(argument));
          }
          return `${name}(${parameters.join(", ")})`;
        }
        case "INDEX":
        case "MATERIALIZED VIEW":
        case "SEQUENCE":
        case "TABLE":
        case "TYPE":
        case "VIEW":
          return yield* encodeQualifiedName(names, qualifiedName(target.name, target.schema));
        default:
          return yield* encodeError("Unknown COMMENT ON target");
      }
    });

  return located(
    "CommentOn",
    make<CommentOn>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if ((yield* take(state, words.comment)) === undefined) {
            return yield* Effect.fail(parseError(cursor, "COMMENT ON"));
          }
          yield* need(state, words.on);
          const target = yield* decodeTarget(state);
          yield* need(state, words.is);
          const at = yield* tokenStart(state.cursor);
          // A key word rejects a `$` token, which only the comment string reads.
          if (at.source[at.offset] !== "$" && (yield* take(state, words.null)) !== undefined) {
            return finish(state, { _tag: "CommentOn" as const, target });
          }
          const text = yield* need(state, commentString);
          if (text === "") {
            return yield* rejectAt(at, emptyComment);
          }
          return finish(state, { _tag: "CommentOn" as const, target, text });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.text === "") {
            return yield* encodeError("A comment is not empty");
          }
          const target = yield* encodeTarget(value.target);
          const text = value.text === undefined ? "NULL" : yield* commentString.encode(value.text);
          return `COMMENT ON ${value.target.kind} ${target} IS ${text}`;
        }),
    }),
  );
};
