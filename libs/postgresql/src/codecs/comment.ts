import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { routineReferenceCodec } from "./alter-function.ts";
import type { RoutineReference } from "./alter-function.ts";
import { decodeSigned } from "./create-aggregate.ts";
import type { AggregateSignature } from "./create-aggregate.ts";
import { encodeExtensionName, readExtensionName } from "./create-extension.ts";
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
import { anyOperator, keyword, numberValue, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import { decodeOperatorName as readOperatorName } from "./operator.ts";
import type { TypeName } from "./type-name.ts";

/** The kinds named by one name. */
type NamedKind =
  | "ACCESS METHOD"
  | "DATABASE"
  | "EVENT TRIGGER"
  | "EXTENSION"
  | "FOREIGN DATA WRAPPER"
  | "LANGUAGE"
  | "PUBLICATION"
  | "ROLE"
  | "SCHEMA"
  | "SERVER"
  | "SUBSCRIPTION"
  | "TABLESPACE";

/** The kinds named by `[schema.]name`. */
type OnTableTarget = Extract<
  CommentTarget,
  { readonly kind: "CONSTRAINT" | "POLICY" | "RULE" | "TRIGGER" }
>;

type RoutineTarget = Extract<
  CommentTarget,
  { readonly kind: "FUNCTION" | "PROCEDURE" | "ROUTINE" }
>;

type QualifiedKind =
  | "COLLATION"
  | "CONVERSION"
  | "DOMAIN"
  | "FOREIGN TABLE"
  | "INDEX"
  | "MATERIALIZED VIEW"
  | "SEQUENCE"
  | "STATISTICS"
  | "TABLE"
  | "TEXT SEARCH CONFIGURATION"
  | "TEXT SEARCH DICTIONARY"
  | "TEXT SEARCH PARSER"
  | "TEXT SEARCH TEMPLATE"
  | "TYPE"
  | "VIEW";

/**
 * The object a `COMMENT ON` names (PostgreSQL `CommentStmt`). `table` is the relation of a column,
 * constraint, policy, rule or trigger. `PROCEDURAL LANGUAGE` is `LANGUAGE`. A routine name has no
 * `arguments` when no list is written. In an `OPERATOR`, an absent `left` is `NONE`; a `NONE` right operand is a syntax error.
 */
export type CommentTarget =
  | { readonly kind: NamedKind; readonly name: string }
  | { readonly kind: QualifiedKind; readonly name: string; readonly schema?: string }
  | {
      readonly column: string;
      readonly kind: "COLUMN";
      readonly schema?: string;
      readonly table: string;
    }
  | {
      readonly kind: "CONSTRAINT" | "POLICY" | "RULE" | "TRIGGER";
      readonly name: string;
      readonly schema?: string;
      readonly table: string;
    }
  | {
      readonly domain: string;
      readonly kind: "DOMAIN CONSTRAINT";
      readonly name: string;
      readonly schema?: string;
    }
  | ({ readonly kind: "FUNCTION" | "PROCEDURE" | "ROUTINE" } & Omit<RoutineReference, "signature">)
  | {
      readonly kind: "AGGREGATE";
      readonly name: string;
      readonly schema?: string;
      readonly signature: AggregateSignature;
    }
  | { readonly kind: "CAST"; readonly source: TypeName; readonly target: TypeName }
  | { readonly kind: "LARGE OBJECT"; readonly oid: string }
  | {
      readonly kind: "OPERATOR";
      readonly left?: TypeName;
      readonly name: string;
      readonly right: TypeName;
      readonly schema?: string;
    }
  | {
      readonly kind: "OPERATOR CLASS" | "OPERATOR FAMILY";
      readonly method: string;
      readonly name: string;
      readonly schema?: string;
    }
  | { readonly kind: "TRANSFORM"; readonly language: string; readonly type: TypeName };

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
  as: keyword("AS"),
  comment: keyword("COMMENT"),
  domain: keyword("DOMAIN"),
  for: keyword("FOR"),
  is: keyword("IS"),
  language: keyword("LANGUAGE"),
  none: keyword("NONE"),
  null: keyword("NULL"),
  on: keyword("ON"),
  using: keyword("USING"),
};

/** How the name after the kind is read; `Word` kinds encode as written. */
type Shape =
  | "aggregate"
  | "cast"
  | "column"
  | "constraint"
  | "extension"
  | "function"
  | "largeObject"
  | "name"
  | "onTable"
  | "operator"
  | "operatorClass"
  | "qualified"
  | "transform";

/** Every kind PostgreSQL comments on, alphabetically. A longer phrase comes before its first word. */
const kinds: readonly (readonly [string, Shape])[] = [
  ["ACCESS METHOD", "name"],
  ["AGGREGATE", "aggregate"],
  ["CAST", "cast"],
  ["COLLATION", "qualified"],
  ["COLUMN", "column"],
  ["CONSTRAINT", "constraint"],
  ["CONVERSION", "qualified"],
  ["DATABASE", "name"],
  ["DOMAIN", "qualified"],
  ["EVENT TRIGGER", "name"],
  ["EXTENSION", "extension"],
  ["FOREIGN DATA WRAPPER", "name"],
  ["FOREIGN TABLE", "qualified"],
  ["FUNCTION", "function"],
  ["INDEX", "qualified"],
  ["LANGUAGE", "name"],
  ["LARGE OBJECT", "largeObject"],
  ["MATERIALIZED VIEW", "qualified"],
  ["OPERATOR CLASS", "operatorClass"],
  ["OPERATOR FAMILY", "operatorClass"],
  ["OPERATOR", "operator"],
  ["POLICY", "onTable"],
  ["PROCEDURAL LANGUAGE", "name"],
  ["PROCEDURE", "function"],
  ["PUBLICATION", "name"],
  ["ROLE", "name"],
  ["ROUTINE", "function"],
  ["RULE", "onTable"],
  ["SCHEMA", "name"],
  ["SEQUENCE", "qualified"],
  ["SERVER", "name"],
  ["STATISTICS", "qualified"],
  ["SUBSCRIPTION", "name"],
  ["TABLE", "qualified"],
  ["TABLESPACE", "name"],
  ["TEXT SEARCH CONFIGURATION", "qualified"],
  ["TEXT SEARCH DICTIONARY", "qualified"],
  ["TEXT SEARCH PARSER", "qualified"],
  ["TEXT SEARCH TEMPLATE", "qualified"],
  ["TRANSFORM", "transform"],
  ["TRIGGER", "onTable"],
  ["TYPE", "qualified"],
  ["VIEW", "qualified"],
];

const kindWords = kinds.map(([kind, shape]) => [kind, shape, phrase(kind)] as const);

const shapeOf = new Map<string, Shape>(kinds);

const emptyComment =
  "supported syntax (IS '' is not supported yet: write IS NULL to remove a comment)";

const expectedKind = `${kinds
  .filter(([kind]) => kind !== "PROCEDURAL LANGUAGE")
  .map(([kind]) => kind)
  .slice(0, -1)
  .join(", ")} or VIEW`;

const qualifiedName = (name: string, schema: string | undefined): QualifiedName =>
  schema === undefined ? { name } : { name, schema };

/** An OID as `decodeSigned` reads it: a number, with its sign. */
export const encodeOid = (oid: string): Effect.Effect<string, EncodeError> =>
  Effect.gen(function* () {
    const negative = typeof oid === "string" && oid.startsWith("-");
    const digits = yield* numberValue.encode(negative ? oid.slice(1) : String(oid));
    return `${negative ? "-" : ""}${digits}`;
  });

/** The codecs of a comment target: `SECURITY LABEL ON` reads the same names (ADR 0073 Decision 13). */
export interface CommentTargetCodecs {
  /** Reads `kind name`; with `allowed`, a kind outside it is rejected with `expected`. */
  readonly decodeTarget: (
    state: Reader,
    allowed?: { readonly expected: string; readonly kinds: ReadonlySet<string> },
  ) => Effect.Effect<CommentTarget, ParseError>;
  readonly encodeTarget: (target: CommentTarget) => Effect.Effect<string, EncodeError>;
}

/** Builds the codecs of a comment target, every kind PostgreSQL comments on (ADR 0061 Decisions 14.1 and 15). */
export const commentTargetCodecs = ({ names, typeName }: CommentOnRules): CommentTargetCodecs => {
  const reference = routineReferenceCodec(names, typeName);

  /** `relation.column` or `schema.relation.column`. */
  const decodeColumn = (state: Reader): Effect.Effect<CommentTarget, ParseError> =>
    Effect.gen(function* () {
      const parts = [yield* need(state, names.columnId)];
      yield* need(state, dot);
      parts.push(yield* need(state, names.columnLabel));
      if ((yield* take(state, dot)) !== undefined) {
        parts.push(yield* need(state, names.columnLabel));
        if (yield* peek(state, dot)) {
          return yield* rejectAt(
            state.cursor,
            "supported syntax (a database-qualified column name is not supported yet)",
          );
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

  const decodeOperatorName = (
    state: Reader,
  ): Effect.Effect<{ readonly name: string; readonly schema?: string }, ParseError> =>
    readOperatorName(names, state);

  const decodeOperatorType = (state: Reader): Effect.Effect<TypeName | undefined, ParseError> =>
    Effect.gen(function* () {
      return (yield* take(state, words.none)) === undefined
        ? yield* need(state, typeName)
        : undefined;
    });

  const decodeShape = (
    kind: string,
    shape: Shape,
    state: Reader,
  ): Effect.Effect<CommentTarget, ParseError> =>
    Effect.gen(function* () {
      switch (shape) {
        case "column":
          return yield* decodeColumn(state);
        case "extension":
          return {
            kind: "EXTENSION" as const,
            name: (yield* readExtensionName(names, state)).name,
          };
        case "name":
          return {
            kind: (kind === "PROCEDURAL LANGUAGE" ? "LANGUAGE" : kind) as NamedKind,
            name: yield* need(state, names.columnId),
          };
        case "qualified": {
          const { name, schema } = yield* decodeQualifiedName(names, state);
          return { kind: kind as QualifiedKind, name, ...(schema === undefined ? {} : { schema }) };
        }
        case "onTable": {
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          const relation = yield* decodeQualifiedName(names, state);
          return {
            kind: kind as "POLICY" | "RULE" | "TRIGGER",
            name,
            ...(relation.schema === undefined ? {} : { schema: relation.schema }),
            table: relation.name,
          };
        }
        case "constraint": {
          const name = yield* need(state, names.columnId);
          yield* need(state, words.on);
          // `ON domain` alone names a table called domain.
          const probe: Reader = { cursor: state.cursor, nodes: [] };
          const onDomain =
            (yield* take(probe, words.domain)) !== undefined &&
            (yield* peek(probe, names.columnId));
          if (onDomain) {
            yield* need(state, words.domain);
          }
          const relation = yield* decodeQualifiedName(names, state);
          const schema = relation.schema === undefined ? {} : { schema: relation.schema };
          return onDomain
            ? { domain: relation.name, kind: "DOMAIN CONSTRAINT" as const, name, ...schema }
            : { kind: "CONSTRAINT" as const, name, ...schema, table: relation.name };
        }
        case "function": {
          const { name, schema, ...rest } = yield* reference.decode(state);
          return {
            kind: kind as "FUNCTION" | "PROCEDURE" | "ROUTINE",
            name,
            ...(schema === undefined ? {} : { schema }),
            ...("arguments" in rest ? { arguments: rest.arguments } : {}),
          } as CommentTarget;
        }
        case "aggregate": {
          const { name, schema, signature } = yield* reference.decode(state, true);
          return {
            kind: "AGGREGATE" as const,
            name,
            ...(schema === undefined ? {} : { schema }),
            signature: signature!,
          };
        }
        case "cast": {
          yield* need(state, openParen);
          const source = yield* need(state, typeName);
          yield* need(state, words.as);
          const target = yield* need(state, typeName);
          yield* need(state, closeParen);
          return { kind: "CAST" as const, source, target };
        }
        case "largeObject":
          return { kind: "LARGE OBJECT" as const, oid: yield* decodeSigned(state) };
        case "operator": {
          const { name, schema } = yield* decodeOperatorName(state);
          yield* need(state, openParen);
          const at = yield* tokenStart(state.cursor);
          const left = yield* decodeOperatorType(state);
          if ((yield* take(state, comma)) === undefined) {
            return yield* rejectAt(
              at,
              "supported syntax (missing argument: use NONE to denote the missing argument of a unary operator)",
            );
          }
          const rightAt = yield* tokenStart(state.cursor);
          const right = yield* decodeOperatorType(state);
          if (right === undefined) {
            return yield* rejectAt(
              rightAt,
              "supported syntax (postfix operators are not supported)",
            );
          }
          yield* need(state, closeParen);
          return {
            kind: "OPERATOR" as const,
            ...(left === undefined ? {} : { left }),
            name,
            right,
            ...(schema === undefined ? {} : { schema }),
          };
        }
        case "operatorClass": {
          const { name, schema } = yield* decodeQualifiedName(names, state);
          yield* need(state, words.using);
          return {
            kind: kind as "OPERATOR CLASS" | "OPERATOR FAMILY",
            method: yield* need(state, names.columnId),
            name,
            ...(schema === undefined ? {} : { schema }),
          };
        }
        case "transform": {
          yield* need(state, words.for);
          const type = yield* need(state, typeName);
          yield* need(state, words.language);
          return { kind: "TRANSFORM" as const, language: yield* need(state, names.columnId), type };
        }
      }
    });

  const decodeTarget: CommentTargetCodecs["decodeTarget"] = (state, allowed) =>
    Effect.gen(function* () {
      const at = yield* tokenStart(state.cursor);
      for (const [kind, shape, codec] of kindWords) {
        if (allowed !== undefined && !allowed.kinds.has(kind)) {
          continue;
        }
        if ((yield* take(state, codec)) !== undefined) {
          return yield* decodeShape(kind, shape, state);
        }
      }
      return yield* rejectAt(at, allowed?.expected ?? expectedKind);
    });

  const encodeTarget = (target: CommentTarget): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      const kind = target?.kind as string | undefined;
      const shape = kind === "DOMAIN CONSTRAINT" ? "constraint" : shapeOf.get(kind ?? "");
      const named = (schema: string | undefined, name: string) =>
        encodeQualifiedName(names, qualifiedName(name, schema));
      switch (shape) {
        case "column": {
          const column = target as Extract<CommentTarget, { readonly kind: "COLUMN" }>;
          const relation = yield* named(column.schema, column.table);
          return `COLUMN ${relation}.${yield* names.columnId.encode(column.column)}`;
        }
        case "extension":
          return `EXTENSION ${yield* encodeExtensionName(names, { name: (target as { name: string }).name })}`;
        case "name": {
          const item = target as Extract<CommentTarget, { readonly kind: NamedKind }>;
          return `${item.kind} ${yield* names.columnId.encode(item.name)}`;
        }
        case "qualified": {
          const item = target as Extract<CommentTarget, { readonly kind: QualifiedKind }>;
          return `${item.kind} ${yield* named(item.schema, item.name)}`;
        }
        case "onTable": {
          const item = target as OnTableTarget;
          return `${item.kind} ${yield* names.columnId.encode(item.name)} ON ${yield* named(item.schema, item.table)}`;
        }
        case "constraint": {
          if (kind === "DOMAIN CONSTRAINT") {
            const item = target as Extract<CommentTarget, { readonly kind: "DOMAIN CONSTRAINT" }>;
            return `CONSTRAINT ${yield* names.columnId.encode(item.name)} ON DOMAIN ${yield* named(item.schema, item.domain)}`;
          }
          const item = target as OnTableTarget;
          return `CONSTRAINT ${yield* names.columnId.encode(item.name)} ON ${yield* named(item.schema, item.table)}`;
        }
        case "function": {
          const item = target as RoutineTarget;
          return `${item.kind} ${yield* reference.encode({
            ...(item.arguments === undefined ? {} : { arguments: item.arguments }),
            name: item.name,
            ...(item.schema === undefined ? {} : { schema: item.schema }),
          })}`;
        }
        case "aggregate": {
          const item = target as Extract<CommentTarget, { readonly kind: "AGGREGATE" }>;
          if (item.signature === undefined) {
            return yield* encodeError("COMMENT ON AGGREGATE needs a signature");
          }
          return `AGGREGATE ${yield* reference.encode({
            name: item.name,
            ...(item.schema === undefined ? {} : { schema: item.schema }),
            signature: item.signature,
          })}`;
        }
        case "cast": {
          const item = target as Extract<CommentTarget, { readonly kind: "CAST" }>;
          return `CAST (${yield* typeName.encode(item.source)} AS ${yield* typeName.encode(item.target)})`;
        }
        case "largeObject": {
          const { oid } = target as Extract<CommentTarget, { readonly kind: "LARGE OBJECT" }>;
          return `LARGE OBJECT ${yield* encodeOid(oid)}`;
        }
        case "operator": {
          const item = target as Extract<CommentTarget, { readonly kind: "OPERATOR" }>;
          const text = yield* anyOperator.encode(item.name);
          const written =
            item.schema === undefined
              ? text
              : `${yield* names.columnId.encode(item.schema)}.${text}`;
          const left = item.left === undefined ? "NONE" : yield* typeName.encode(item.left);
          return `OPERATOR ${written}(${left}, ${yield* typeName.encode(item.right)})`;
        }
        case "operatorClass": {
          const item = target as Extract<
            CommentTarget,
            { readonly kind: "OPERATOR CLASS" | "OPERATOR FAMILY" }
          >;
          return `${item.kind} ${yield* named(item.schema, item.name)} USING ${yield* names.columnId.encode(item.method)}`;
        }
        case "transform": {
          const item = target as Extract<CommentTarget, { readonly kind: "TRANSFORM" }>;
          return `TRANSFORM FOR ${yield* typeName.encode(item.type)} LANGUAGE ${yield* names.columnId.encode(item.language)}`;
        }
        default:
          return yield* encodeError("Unknown COMMENT ON target");
      }
    });

  return { decodeTarget, encodeTarget };
};

/** Builds `COMMENT ON`, every kind PostgreSQL comments on (ADR 0061 Decisions 14.1 and 15). */
export const commentOnRule = ({ names, typeName }: CommentOnRules): Codec<CommentOn> => {
  const { decodeTarget, encodeTarget } = commentTargetCodecs({ names, typeName });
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
          if ((yield* take(state, words.null)) !== undefined) {
            return finish(state, { _tag: "CommentOn" as const, target });
          }
          const text = yield* need(state, stringValue);
          if (text === "") {
            // ADR 0074 Decisions 4.5 and 8.4: on a role, database or tablespace, `''` removes the
            // comment, as `NULL` does.
            return target.kind === "DATABASE" ||
              target.kind === "ROLE" ||
              target.kind === "TABLESPACE"
              ? finish(state, { _tag: "CommentOn" as const, target })
              : yield* rejectAt(at, emptyComment);
          }
          return finish(state, { _tag: "CommentOn" as const, target, text });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          if (value.text === "") {
            return yield* encodeError("A comment is not empty");
          }
          const target = yield* encodeTarget(value.target);
          const text = value.text === undefined ? "NULL" : yield* stringValue.encode(value.text);
          return `COMMENT ON ${target} IS ${text}`;
        }),
    }),
  );
};
