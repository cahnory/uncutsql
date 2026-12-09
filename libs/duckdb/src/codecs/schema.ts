import { Effect } from "effect";

import { attempt, EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, Read, SourceNode } from "@uncutsql/codec";
import { lowercaseAscii } from "@uncutsql/core/utils";

import { scanWord } from "../lexer/identifier.ts";
import type { AlterTable } from "./alter-table.ts";
import type { CreateIndex } from "./create-index.ts";
import type { CreateSchema } from "./create-schema.ts";
import type { CreateTable } from "./create-table/types.ts";
import type { CreateView } from "./create-view.ts";
import type { CreateTemporaryTable, Guard, Insert } from "./data.ts";
import type { DropIndex, DropSchema, DropTable, DropView } from "./drop.ts";
import type { Begin, Commit } from "./session.ts";
import { notSupportedYet } from "./unsupported.ts";

/** A schema statement. */
export type Statement =
  | AlterTable
  | Begin
  | Commit
  | CreateIndex
  | CreateSchema
  | CreateTable
  | CreateTemporaryTable
  | CreateView
  | DropIndex
  | DropSchema
  | DropTable
  | DropView
  | Guard
  | Insert;

/** A statement kind: the codec of the statements read after a verb and its keywords. */
export interface StatementMember<A extends { readonly _tag: string }> {
  /** Reads from the verb and writes the whole statement, without terminator. */
  readonly codec: Codec<A>;
  /** The words after the verb (and its modifiers) that select this member; none: the verb alone. */
  readonly keywords: readonly string[];
  /** Words accepted between the verb and the keyword, for dispatch only; the codec judges them. */
  readonly modifiers: readonly string[];
  /** One entry per tag the codec writes: the encoder's dispatch table. */
  readonly tags: { readonly [Tag in A["_tag"]]: true };
  /** The first word of the statement, in lower case; `create` when absent. */
  readonly verb?: "alter" | "begin" | "commit" | "drop" | "insert" | "select";
}

/** The DuckDB statement kinds. */
export interface DuckdbStatementMembers {
  readonly ALTER_TABLE: StatementMember<AlterTable>;
  readonly BEGIN: StatementMember<Begin>;
  readonly COMMIT: StatementMember<Commit>;
  readonly DROP_INDEX: StatementMember<DropIndex>;
  readonly DROP_SCHEMA: StatementMember<DropSchema>;
  readonly DROP_TABLE: StatementMember<DropTable>;
  readonly DROP_VIEW: StatementMember<DropView>;
  readonly INDEX: StatementMember<CreateIndex>;
  readonly INSERT: StatementMember<Insert>;
  readonly SCHEMA: StatementMember<CreateSchema>;
  readonly SELECT: StatementMember<Guard>;
  readonly TABLE: StatementMember<CreateTable | CreateTemporaryTable>;
  readonly VIEW: StatementMember<CreateView>;
}

/** `CREATE TEMPORARY TABLE … AS` when it matches, otherwise `CREATE TABLE`. */
const tableStatement = (
  temporary: Codec<CreateTemporaryTable>,
  table: Codec<CreateTable>,
): Codec<CreateTable | CreateTemporaryTable> =>
  make<CreateTable | CreateTemporaryTable>({
    decode: (cursor) =>
      Effect.flatMap(attempt(temporary, cursor), (found) =>
        found === undefined
          ? (table.decode(cursor) as Effect.Effect<Read<CreateTable | CreateTemporaryTable>, never>)
          : Effect.succeed(found),
      ),
    encode: (value) =>
      value?._tag === "CreateTemporaryTable" ? temporary.encode(value) : table.encode(value),
  });

/** Builds the statement kinds of the subset. */
export const duckdbStatementMembers = (codecs: {
  readonly alterTable: Codec<AlterTable>;
  readonly begin: Codec<Begin>;
  readonly commit: Codec<Commit>;
  readonly createIndex: Codec<CreateIndex>;
  readonly createSchema: Codec<CreateSchema>;
  readonly createTable: Codec<CreateTable>;
  readonly createTemporaryTable: Codec<CreateTemporaryTable>;
  readonly createView: Codec<CreateView>;
  readonly dropIndex: Codec<DropIndex>;
  readonly dropSchema: Codec<DropSchema>;
  readonly dropTable: Codec<DropTable>;
  readonly dropView: Codec<DropView>;
  readonly guard: Codec<Guard>;
  readonly insert: Codec<Insert>;
}): DuckdbStatementMembers => ({
  ALTER_TABLE: {
    codec: codecs.alterTable,
    keywords: ["table"],
    modifiers: [],
    tags: { AlterTable: true },
    verb: "alter",
  },
  BEGIN: {
    codec: codecs.begin,
    keywords: [],
    modifiers: [],
    tags: { Begin: true },
    verb: "begin",
  },
  COMMIT: {
    codec: codecs.commit,
    keywords: [],
    modifiers: [],
    tags: { Commit: true },
    verb: "commit",
  },
  DROP_INDEX: {
    codec: codecs.dropIndex,
    keywords: ["index"],
    modifiers: [],
    tags: { DropIndex: true },
    verb: "drop",
  },
  DROP_SCHEMA: {
    codec: codecs.dropSchema,
    keywords: ["schema"],
    modifiers: [],
    tags: { DropSchema: true },
    verb: "drop",
  },
  DROP_TABLE: {
    codec: codecs.dropTable,
    keywords: ["table"],
    modifiers: [],
    tags: { DropTable: true },
    verb: "drop",
  },
  DROP_VIEW: {
    codec: codecs.dropView,
    keywords: ["view"],
    modifiers: [],
    tags: { DropView: true },
    verb: "drop",
  },
  INDEX: {
    codec: codecs.createIndex,
    keywords: ["index"],
    // OR REPLACE is rejected by the codec with a message naming it.
    modifiers: ["or", "replace", "unique"],
    tags: { CreateIndex: true },
  },
  INSERT: {
    codec: codecs.insert,
    keywords: [],
    modifiers: [],
    tags: { Insert: true },
    verb: "insert",
  },
  SCHEMA: {
    codec: codecs.createSchema,
    keywords: ["schema"],
    // OR REPLACE is rejected by the codec with a message naming it.
    modifiers: ["or", "replace"],
    tags: { CreateSchema: true },
  },
  SELECT: {
    codec: codecs.guard,
    keywords: [],
    modifiers: [],
    tags: { Guard: true },
    verb: "select",
  },
  TABLE: {
    codec: tableStatement(codecs.createTemporaryTable, codecs.createTable),
    keywords: ["table"],
    // TEMP before … AS is read; the CREATE TABLE codec rejects the other forms by name.
    modifiers: ["or", "replace", "temp", "temporary"],
    tags: { CreateTable: true, CreateTemporaryTable: true },
  },
  VIEW: {
    codec: codecs.createView,
    keywords: ["view"],
    // Rejected by the CREATE VIEW codec with a message naming them.
    modifiers: ["or", "replace", "temp", "temporary", "secure"],
    tags: { CreateView: true },
  },
});

/** A member of any statement type; its codec's `encode` is a method, compared bivariantly. */
interface AnyStatementMember {
  readonly codec: {
    decode(cursor: Cursor): Effect.Effect<Read<{ readonly _tag: string }>, unknown, unknown>;
    encode(value: { readonly _tag: string }): Effect.Effect<string, unknown, unknown>;
  };
  readonly keywords: readonly string[];
  readonly modifiers: readonly string[];
  readonly tags: Readonly<Record<string, true>>;
  readonly verb?: string;
}

/** The next bare word at `cursor`, folded, and the cursor after it. */
const word = (cursor: Cursor): { readonly next: Cursor; readonly word: string } | undefined => {
  const end = scanWord(cursor.source, cursor.offset);
  return end === undefined
    ? undefined
    : {
        next: { ...cursor, offset: end },
        word: lowercaseAscii(cursor.source.slice(cursor.offset, end)),
      };
};

/** The members of one verb. */
interface Verb {
  bare?: AnyStatementMember["codec"];
  readonly modifiers: Set<string>;
  readonly readers: Map<string, AnyStatementMember["codec"]>;
}

/**
 * Builds one statement, without terminator, from a member record: it reads the verb, the
 * modifiers of that verb's members and a keyword, then runs that keyword's member from the verb,
 * so errors keep their positions. A member without keywords is selected by its verb alone. Any
 * other statement is a committed error saying it is not supported yet, and a value whose
 * `_tag` no member claims fails to encode. A tag, or a keyword of one verb, claimed twice
 * throws a `TypeError`.
 */
export const statementRule = (
  members: DuckdbStatementMembers,
  trivia: Codec<void>,
): Codec<Statement> => {
  const record = members as unknown as Readonly<Record<string, AnyStatementMember>>;
  const writers = new Map<string, AnyStatementMember["codec"]>();
  const verbs = new Map<string, Verb>();
  for (const member of Object.values(record)) {
    const verb = member.verb ?? "create";
    const entry: Verb = verbs.get(verb) ?? { modifiers: new Set(), readers: new Map() };
    verbs.set(verb, entry);
    for (const modifier of member.modifiers) {
      entry.modifiers.add(modifier);
    }
    if (member.keywords.length === 0) {
      if (entry.bare !== undefined) {
        // oxlint-disable-next-line workspace/no-throw -- grammar construction from a code-authored member record; a shared verb is a bug in our grammar
        throw new TypeError(`statementRule found ${verb} in two statement members`);
      }
      entry.bare = member.codec;
    }
    for (const key of member.keywords) {
      if (entry.readers.has(key)) {
        // oxlint-disable-next-line workspace/no-throw -- grammar construction from a code-authored member record; a shared keyword is a bug in our grammar
        throw new TypeError(`statementRule found ${key} in two statement members`);
      }
      entry.readers.set(key, member.codec);
    }
    for (const tag of Object.keys(member.tags)) {
      if (writers.has(tag)) {
        // oxlint-disable-next-line workspace/no-throw -- grammar construction from a code-authored member record; a shared tag is a bug in our grammar
        throw new TypeError(`statementRule found ${tag} in two statement members`);
      }
      writers.set(tag, member.codec);
    }
  }
  return make<Statement>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = (yield* trivia.decode(cursor)).next;
        const first = word(start);
        if (first === undefined) {
          return yield* Effect.fail(parseError(start, "a statement"));
        }
        const verb = verbs.get(first.word);
        let codec = verb?.bare;
        let found: string | undefined;
        if (codec === undefined) {
          let next = (yield* trivia.decode(first.next)).next;
          let second = word(next);
          while (second !== undefined && verb?.modifiers.has(second.word)) {
            next = (yield* trivia.decode(second.next)).next;
            second = word(next);
          }
          found = second?.word;
          codec = found === undefined ? undefined : verb?.readers.get(found);
        }
        if (codec === undefined) {
          const named = ["alter", "create", "drop"].includes(first.word);
          const subject = [first.word, ...(named && found !== undefined ? [found] : [])]
            .join(" ")
            .toUpperCase();
          return yield* Effect.fail(notSupportedYet(start, `The ${subject} statement`));
        }
        return (yield* codec.decode(start)) as Read<Statement>;
      }) as Effect.Effect<Read<Statement>, never>,
    encode: (value) => {
      const tag: unknown = (value as { readonly _tag?: unknown } | null)?._tag;
      const writer = typeof tag === "string" ? writers.get(tag) : undefined;
      return writer === undefined
        ? Effect.fail(new EncodeError({ message: `No statement member writes ${String(tag)}` }))
        : (writer.encode(value) as Effect.Effect<string, EncodeError>);
    },
  });
};

/**
 * Builds a schema document: statements separated by `;`, with an optional final `;` and empty
 * statements. Each statement is written followed by `;`, one per line.
 */
export const schemaRule = (
  statement: Codec<Statement>,
  trivia: Codec<void>,
): Codec<readonly Statement[]> =>
  make<readonly Statement[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        let next = (yield* trivia.decode(cursor)).next;
        const statements: Statement[] = [];
        const nodes: SourceNode[] = [];
        while (next.offset < next.source.length) {
          if (next.source[next.offset] === ";") {
            next = (yield* trivia.decode({ ...next, offset: next.offset + 1 })).next;
            continue;
          }
          const start = next.offset;
          const result = yield* statement.decode(next);
          next = (yield* trivia.decode(result.next)).next;
          statements.push(result.value);
          if (next.offset < next.source.length) {
            if (next.source[next.offset] !== ";") {
              return yield* Effect.fail(parseError(next, '";" between statements', true));
            }
            next = { ...next, offset: next.offset + 1 };
          }
          nodes.push({ children: result.nodes, end: next.offset, kind: result.value._tag, start });
          next = (yield* trivia.decode(next)).next;
        }
        return read(statements, next, nodes);
      }),
    encode: (statements) =>
      Effect.gen(function* () {
        if (!Array.isArray(statements)) {
          return yield* Effect.fail(new EncodeError({ message: "A schema is a statement list" }));
        }
        const parts: string[] = [];
        for (const value of statements as readonly Statement[]) {
          parts.push(`${yield* statement.encode(value)};`);
        }
        return parts.join("\n");
      }),
  });
