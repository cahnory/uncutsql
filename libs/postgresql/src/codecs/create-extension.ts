import { Effect } from "effect";

import { encodeError, located, make, parseError } from "@uncutsql/codec";
import type { Codec, EncodeError, ParseError } from "@uncutsql/codec";

import { routineReferenceCodec, routineWords } from "./alter-function.ts";
import type { RoutineReference, RoutineWord } from "./alter-function.ts";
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
import type { Reader } from "./create-table/clauses.ts";
import { rejectAt, tokenStart } from "./expression/members.ts";
import { anyOperator, keyword, stringValue } from "./lexical.ts";
import type { PostgresNames } from "./lexical.ts";
import type { TypeName } from "./type-name.ts";

/** The `VERSION` of an extension as written: a string literal or an identifier. */
export interface ExtensionVersion {
  readonly kind: "identifier" | "string";
  /** An identifier was written in quotes that it does not need. */
  readonly quoted?: true;
  readonly value: string;
}

/**
 * `CREATE EXTENSION [IF NOT EXISTS] name [WITH] [SCHEMA schema] [VERSION version] [CASCADE]` (ADR
 * 0026 Decision 1, ADR 0061 Decision 13.1). The AST keeps the written form, so formatting is a fixed point. The diagnostics
 * about the name belong to the model.
 */
export interface CreateExtension {
  readonly _tag: "CreateExtension";
  /** `CASCADE`, written: the catalog's required extensions are created too. */
  readonly cascade?: true;
  readonly ifNotExists: boolean;
  readonly name: string;
  /** The name was written in quotes that it does not need. */
  readonly quoted?: true;
  readonly schema?: string;
  readonly version?: ExtensionVersion;
  /** `VERSION` was written before `SCHEMA`. */
  readonly versionFirst?: true;
  readonly with?: true;
}

/** `ALTER EXTENSION name UPDATE [TO version]` (ADR 0036, ADR 0061 Decision 13.2). */
export interface AlterExtensionUpdate {
  readonly _tag: "AlterExtensionUpdate";
  readonly name: string;
  /** The name was written in quotes that it does not need. */
  readonly quoted?: true;
  /** Absent without `TO`: the server's default version. */
  readonly version?: ExtensionVersion;
}

/** `ALTER EXTENSION name SET SCHEMA schema` (ADR 0061 Decision 13.2). */
export interface AlterExtensionSetSchema {
  readonly _tag: "AlterExtensionSetSchema";
  readonly name: string;
  /** The name was written in quotes that it does not need. */
  readonly quoted?: true;
  readonly schema: string;
}

/** The member kinds that name one unqualified object. */
export type PlainMemberKind =
  | "ACCESS METHOD"
  | "EVENT TRIGGER"
  | "FOREIGN DATA WRAPPER"
  | "LANGUAGE"
  | "SCHEMA"
  | "SERVER";

/** The member kinds that name one object, `[schema.]name`. */
export type QualifiedMemberKind =
  | "COLLATION"
  | "CONVERSION"
  | "DOMAIN"
  | "FOREIGN TABLE"
  | "MATERIALIZED VIEW"
  | "SEQUENCE"
  | "TABLE"
  | "TEXT SEARCH CONFIGURATION"
  | "TEXT SEARCH DICTIONARY"
  | "TEXT SEARCH PARSER"
  | "TEXT SEARCH TEMPLATE"
  | "TYPE"
  | "VIEW";

/** The object an `ALTER EXTENSION … ADD | DROP` names (PostgreSQL 18 `object_type_name` forms). */
export type ExtensionMember =
  | {
      readonly kind: PlainMemberKind;
      readonly name: string;
      /** `PROCEDURAL LANGUAGE` was written. */
      readonly procedural?: true;
    }
  | { readonly kind: QualifiedMemberKind; readonly name: string; readonly schema?: string }
  | ({ readonly kind: RoutineWord } & RoutineReference)
  | { readonly kind: "CAST"; readonly source: TypeName; readonly target: TypeName }
  | {
      readonly kind: "OPERATOR";
      /** The operator token, `===`. */
      readonly left?: TypeName;
      readonly name: string;
      readonly right?: TypeName;
      readonly schema?: string;
    }
  | {
      readonly kind: "OPERATOR CLASS" | "OPERATOR FAMILY";
      readonly method: string;
      readonly name: string;
      readonly schema?: string;
    }
  | { readonly kind: "TRANSFORM"; readonly language: string; readonly type: TypeName };

/** `ALTER EXTENSION name ADD | DROP member` (ADR 0061 Decisions 13.3 and 15.2). */
export interface AlterExtensionMember {
  readonly _tag: "AlterExtensionMember";
  readonly action: "ADD" | "DROP";
  readonly member: ExtensionMember;
  readonly name: string;
  /** The name was written in quotes that it does not need. */
  readonly quoted?: true;
}

export type AlterExtension = AlterExtensionMember | AlterExtensionSetSchema | AlterExtensionUpdate;

const words = {
  add: keyword("ADD"),
  alter: keyword("ALTER"),
  as: keyword("AS"),
  cascade: keyword("CASCADE"),
  create: keyword("CREATE"),
  drop: keyword("DROP"),
  extension: keyword("EXTENSION"),
  for: keyword("FOR"),
  from: keyword("FROM"),
  ifNotExists: phrase("IF NOT EXISTS"),
  language: keyword("LANGUAGE"),
  none: keyword("NONE"),
  procedural: keyword("PROCEDURAL"),
  schema: keyword("SCHEMA"),
  set: keyword("SET"),
  to: keyword("TO"),
  update: keyword("UPDATE"),
  using: keyword("USING"),
  version: keyword("VERSION"),
  with: keyword("WITH"),
};

export const redundantOptions = "supported syntax (conflicting or redundant options)";

/** Rejects `FROM old_version`, a parse error in PostgreSQL 18, by name. */
const rejectFrom = (state: Reader): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    const at = state.cursor;
    if ((yield* take(state, words.from)) !== undefined) {
      return yield* rejectAt(at, "supported syntax (FROM old_version is not supported yet)");
    }
  });

/** Rejects `CASCADE` and `FROM old_version` by name, where a declaration does not take them. */
export const rejectExtensionForms = (state: Reader): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    const at = state.cursor;
    if ((yield* take(state, words.cascade)) !== undefined) {
      return yield* rejectAt(
        at,
        "supported syntax (CASCADE is not supported in a declaration: declare each required extension with its own DECLARE EXTERNAL EXTENSION)",
      );
    }
    yield* rejectFrom(state);
  });

/** An identifier, with whether it was written in quotes that canonical text leaves out. */
const readIdentifier = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<{ readonly quoted?: true; readonly value: string }, ParseError> =>
  Effect.gen(function* () {
    const at = yield* tokenStart(state.cursor);
    const value = yield* need(state, names.columnId);
    const bare = yield* Effect.map(
      names.columnId.encode(value),
      (text) => !text.startsWith('"'),
    ).pipe(Effect.orElseSucceed(() => false));
    return at.source[at.offset] === '"' && bare ? { quoted: true, value } : { value };
  });

const encodeIdentifier = (names: PostgresNames, value: string, quoted: true | undefined) =>
  Effect.map(names.columnId.encode(value), (text) =>
    quoted === true && !text.startsWith('"') ? `"${text}"` : text,
  );

const rejectQualified = (state: Reader, what: string): Effect.Effect<void, ParseError> =>
  Effect.gen(function* () {
    const at = state.cursor;
    if ((yield* take(state, dot)) !== undefined) {
      return yield* rejectAt(at, `supported syntax (a qualified ${what} is not supported)`);
    }
  });

/** The extension name, which is never schema-qualified. */
export const readExtensionName = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    const { quoted, value } = yield* readIdentifier(names, state);
    yield* rejectQualified(state, "extension name");
    return { name: value, ...(quoted === undefined ? {} : { quoted }) };
  });

export const encodeExtensionName = (
  names: PostgresNames,
  value: { readonly name: string; readonly quoted?: true },
) => encodeIdentifier(names, value.name, value.quoted);

/** The schema after `SCHEMA`. */
export const readExtensionSchema = (names: PostgresNames, state: Reader) =>
  Effect.gen(function* () {
    const schema = yield* need(state, names.columnId);
    yield* rejectQualified(state, "schema name");
    return schema;
  });

/** The version after `VERSION`. */
export const readExtensionVersion = (
  names: PostgresNames,
  state: Reader,
): Effect.Effect<ExtensionVersion, ParseError> =>
  Effect.gen(function* () {
    const string = yield* take(state, stringValue);
    if (string !== undefined) {
      return { kind: "string", value: string.value };
    }
    return { kind: "identifier", ...(yield* readIdentifier(names, state)) };
  });

export const encodeExtensionVersion = (
  names: PostgresNames,
  version: ExtensionVersion,
): Effect.Effect<string, EncodeError> =>
  Effect.suspend((): Effect.Effect<string, EncodeError> => {
    switch (version.kind) {
      case "string":
        return stringValue.encode(version.value) as Effect.Effect<string, EncodeError>;
      case "identifier":
        return encodeIdentifier(names, version.value, version.quoted) as Effect.Effect<
          string,
          EncodeError
        >;
      default:
        return encodeError("An extension version is a string or an identifier");
    }
  });

/** Builds `CREATE EXTENSION`; `FROM` and repeated clauses are rejected. */
export const createExtensionRule = (names: PostgresNames): Codec<CreateExtension> =>
  located(
    "CreateExtension",
    make<CreateExtension>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.create)) === undefined ||
            (yield* take(state, words.extension)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "CREATE EXTENSION"));
          }
          const ifNotExists = (yield* take(state, words.ifNotExists)) !== undefined;
          const name = yield* readExtensionName(names, state);
          const withWord = (yield* take(state, words.with)) !== undefined;
          let schema: string | undefined;
          let version: ExtensionVersion | undefined;
          let versionFirst = false;
          let cascade = false;
          for (;;) {
            yield* rejectFrom(state);
            const at = state.cursor;
            if ((yield* take(state, words.cascade)) !== undefined) {
              if (cascade) {
                return yield* rejectAt(at, redundantOptions);
              }
              cascade = true;
            } else if ((yield* take(state, words.schema)) !== undefined) {
              if (schema !== undefined) {
                return yield* rejectAt(at, redundantOptions);
              }
              versionFirst = version !== undefined;
              schema = yield* readExtensionSchema(names, state);
            } else if ((yield* take(state, words.version)) !== undefined) {
              if (version !== undefined) {
                return yield* rejectAt(at, redundantOptions);
              }
              version = yield* readExtensionVersion(names, state);
            } else {
              break;
            }
          }
          return finish(state, {
            _tag: "CreateExtension" as const,
            ifNotExists,
            ...name,
            ...(cascade ? { cascade: true as const } : {}),
            ...(schema === undefined ? {} : { schema }),
            ...(version === undefined ? {} : { version }),
            ...(versionFirst ? { versionFirst: true as const } : {}),
            ...(withWord ? { with: true as const } : {}),
          });
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const name = yield* encodeExtensionName(names, value);
          const schema =
            value.schema === undefined
              ? []
              : [`SCHEMA ${yield* names.columnId.encode(value.schema)}`];
          const version =
            value.version === undefined
              ? []
              : [`VERSION ${yield* encodeExtensionVersion(names, value.version)}`];
          return [
            `CREATE EXTENSION ${value.ifNotExists === true ? "IF NOT EXISTS " : ""}${name}`,
            ...(value.with === true ? ["WITH"] : []),
            ...(value.versionFirst === true ? [...version, ...schema] : [...schema, ...version]),
            ...(value.cascade === true ? ["CASCADE"] : []),
          ].join(" ");
        }),
    }),
  );

const plainKinds: readonly PlainMemberKind[] = [
  "ACCESS METHOD",
  "EVENT TRIGGER",
  "FOREIGN DATA WRAPPER",
  "SCHEMA",
  "SERVER",
];

const qualifiedKinds: readonly QualifiedMemberKind[] = [
  "COLLATION",
  "CONVERSION",
  "DOMAIN",
  "FOREIGN TABLE",
  "MATERIALIZED VIEW",
  "SEQUENCE",
  "TABLE",
  "TEXT SEARCH CONFIGURATION",
  "TEXT SEARCH DICTIONARY",
  "TEXT SEARCH PARSER",
  "TEXT SEARCH TEMPLATE",
  "TYPE",
  "VIEW",
];

const kindPhrases = new Map(
  [...plainKinds, ...qualifiedKinds, "CAST", "OPERATOR CLASS", "OPERATOR FAMILY", "OPERATOR"].map(
    (kind) => [kind, phrase(kind)] as const,
  ),
);

const schemaOf = (schema: string | undefined) => (schema === undefined ? {} : { schema });

/** Builds `ALTER EXTENSION`: `UPDATE`, `SET SCHEMA`, and `ADD` or `DROP` of a member. */
export const alterExtensionRule = ({
  names,
  typeName,
}: {
  readonly names: PostgresNames;
  readonly typeName: Codec<TypeName>;
}): Codec<AlterExtension> => {
  const reference = routineReferenceCodec(names, typeName);

  const operatorArgument = (state: Reader): Effect.Effect<TypeName | undefined, ParseError> =>
    Effect.gen(function* () {
      return (yield* take(state, words.none)) !== undefined
        ? undefined
        : yield* need(state, typeName);
    });

  const decodeOperator = (state: Reader): Effect.Effect<ExtensionMember, ParseError> =>
    Effect.gen(function* () {
      const schema = (yield* take(state, names.columnId))?.value;
      if (schema !== undefined) {
        yield* need(state, dot);
      }
      const name = yield* need(state, anyOperator);
      yield* need(state, openParen);
      const left = yield* operatorArgument(state);
      yield* need(state, comma);
      const right = yield* operatorArgument(state);
      yield* need(state, closeParen);
      return {
        kind: "OPERATOR" as const,
        ...(left === undefined ? {} : { left }),
        name,
        ...(right === undefined ? {} : { right }),
        ...schemaOf(schema),
      };
    });

  const decodeMember = (state: Reader): Effect.Effect<ExtensionMember, ParseError> =>
    Effect.gen(function* () {
      const at = yield* tokenStart(state.cursor);
      for (const [kind, codec] of routineWords) {
        if ((yield* take(state, codec)) !== undefined) {
          return { kind, ...(yield* reference.decode(state, kind === "AGGREGATE")) };
        }
      }
      if ((yield* take(state, words.procedural)) !== undefined) {
        yield* need(state, words.language);
        const name = yield* need(state, names.columnId);
        return { kind: "LANGUAGE" as const, name, procedural: true as const };
      }
      if ((yield* take(state, words.language)) !== undefined) {
        return { kind: "LANGUAGE" as const, name: yield* need(state, names.columnId) };
      }
      if ((yield* take(state, phrase("TRANSFORM"))) !== undefined) {
        yield* need(state, words.for);
        const type = yield* need(state, typeName);
        yield* need(state, words.language);
        return { kind: "TRANSFORM" as const, language: yield* need(state, names.columnId), type };
      }
      // A longer phrase comes before its first word: `OPERATOR CLASS` before `OPERATOR`.
      for (const kind of [
        ...qualifiedKinds,
        ...plainKinds,
        "CAST",
        "OPERATOR CLASS",
        "OPERATOR FAMILY",
      ] as const) {
        if ((yield* take(state, kindPhrases.get(kind)!)) === undefined) {
          continue;
        }
        if (kind === "CAST") {
          yield* need(state, openParen);
          const source = yield* need(state, typeName);
          yield* need(state, words.as);
          const target = yield* need(state, typeName);
          yield* need(state, closeParen);
          return { kind, source, target };
        }
        if (kind === "OPERATOR CLASS" || kind === "OPERATOR FAMILY") {
          const { name, schema } = yield* decodeQualifiedName(names, state);
          yield* need(state, words.using);
          const method = yield* need(state, names.columnId);
          return { kind, method, name, ...schemaOf(schema) };
        }
        if ((plainKinds as readonly string[]).includes(kind)) {
          return { kind: kind as PlainMemberKind, name: yield* need(state, names.columnId) };
        }
        const { name, schema } = yield* decodeQualifiedName(names, state);
        return { kind: kind as QualifiedMemberKind, name, ...schemaOf(schema) };
      }
      if (yield* peek(state, kindPhrases.get("OPERATOR")!)) {
        yield* need(state, kindPhrases.get("OPERATOR")!);
        return yield* decodeOperator(state);
      }
      return yield* rejectAt(at, "an object kind that ALTER EXTENSION adds or drops");
    });

  const encodeType = (type: TypeName | undefined) =>
    type === undefined ? Effect.succeed("NONE") : typeName.encode(type);

  const encodeMember = (member: ExtensionMember): Effect.Effect<string, EncodeError> =>
    Effect.gen(function* () {
      switch (member.kind) {
        case "AGGREGATE":
        case "FUNCTION":
        case "PROCEDURE":
        case "ROUTINE":
          return `${member.kind} ${yield* reference.encode(member)}`;
        case "LANGUAGE":
          return `${member.procedural === true ? "PROCEDURAL " : ""}LANGUAGE ${yield* names.columnId.encode(member.name)}`;
        case "TRANSFORM":
          return `TRANSFORM FOR ${yield* typeName.encode(member.type)} LANGUAGE ${yield* names.columnId.encode(member.language)}`;
        case "CAST":
          return `CAST (${yield* typeName.encode(member.source)} AS ${yield* typeName.encode(member.target)})`;
        case "OPERATOR": {
          const operatorName = yield* anyOperator.encode(member.name);
          const written =
            member.schema === undefined
              ? operatorName
              : `${yield* names.columnId.encode(member.schema)}.${operatorName}`;
          return `OPERATOR ${written} (${yield* encodeType(member.left)}, ${yield* encodeType(member.right)})`;
        }
        case "OPERATOR CLASS":
        case "OPERATOR FAMILY": {
          const name = yield* encodeQualifiedName(names, {
            name: member.name,
            ...schemaOf(member.schema),
          });
          return `${member.kind} ${name} USING ${yield* names.columnId.encode(member.method)}`;
        }
        default: {
          if ((plainKinds as readonly string[]).includes(member.kind)) {
            return `${member.kind} ${yield* names.columnId.encode(member.name)}`;
          }
          if (!(qualifiedKinds as readonly string[]).includes(member.kind)) {
            return yield* encodeError("Unknown ALTER EXTENSION member kind");
          }
          const name = yield* encodeQualifiedName(names, {
            name: member.name,
            ...schemaOf((member as { readonly schema?: string }).schema),
          });
          return `${member.kind} ${name}`;
        }
      }
    });

  return located(
    "AlterExtension",
    make<AlterExtension>({
      decode: (cursor) =>
        Effect.gen(function* () {
          const state = reader(cursor);
          if (
            (yield* take(state, words.alter)) === undefined ||
            (yield* take(state, words.extension)) === undefined
          ) {
            return yield* Effect.fail(parseError(cursor, "ALTER EXTENSION"));
          }
          const name = yield* readExtensionName(names, state);
          const action = yield* tokenStart(state.cursor);
          if ((yield* take(state, words.update)) !== undefined) {
            if ((yield* take(state, words.to)) === undefined) {
              return finish(state, { _tag: "AlterExtensionUpdate" as const, ...name });
            }
            const version = yield* readExtensionVersion(names, state);
            return finish(state, { _tag: "AlterExtensionUpdate" as const, ...name, version });
          }
          if ((yield* take(state, words.set)) !== undefined) {
            yield* need(state, words.schema);
            const schema = yield* readExtensionSchema(names, state);
            return finish(state, { _tag: "AlterExtensionSetSchema" as const, ...name, schema });
          }
          for (const [word, written] of [
            [words.add, "ADD"],
            [words.drop, "DROP"],
          ] as const) {
            if ((yield* take(state, word)) !== undefined) {
              const member = yield* decodeMember(state);
              return finish(state, {
                _tag: "AlterExtensionMember" as const,
                action: written,
                member,
                ...name,
              });
            }
          }
          return yield* rejectAt(action, "UPDATE, SET SCHEMA, ADD or DROP");
        }),
      encode: (value) =>
        Effect.gen(function* () {
          const name = yield* encodeExtensionName(names, value);
          if (value._tag === "AlterExtensionMember") {
            if (value.action !== "ADD" && value.action !== "DROP") {
              return yield* encodeError("ALTER EXTENSION adds or drops a member");
            }
            return `ALTER EXTENSION ${name} ${value.action} ${yield* encodeMember(value.member)}`;
          }
          if (value._tag === "AlterExtensionSetSchema") {
            return `ALTER EXTENSION ${name} SET SCHEMA ${yield* names.columnId.encode(value.schema)}`;
          }
          if (value.version === undefined) {
            return `ALTER EXTENSION ${name} UPDATE`;
          }
          const version = yield* encodeExtensionVersion(names, value.version);
          return `ALTER EXTENSION ${name} UPDATE TO ${version}`;
        }),
    }),
  );
};
