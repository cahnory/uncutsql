import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, Read, SourceNode } from "@uncutsql/codec";

import { identifierCharacter } from "../lexer/characters.ts";
import type { CreateDatabase } from "./create-database.ts";
import type { CreateIndex } from "./create-index.ts";
import type { CreateTable } from "./create-table/types.ts";
import { createViewKeywords, createViewModifiers } from "./create-view.ts";
import type { CreateView } from "./create-view.ts";

/** A schema statement. */
export type Statement = CreateDatabase | CreateIndex | CreateTable | CreateView;

/** A statement kind: the codec of the statements read after `CREATE` and its keywords. */
export interface StatementMember<A extends { readonly _tag: string }> {
  /** Reads from `CREATE` and writes the whole statement, without terminator. */
  readonly codec: Codec<A>;
  /** The words after `CREATE` (and its modifiers) that select this member, in lower case. */
  readonly keywords: readonly string[];
  /** Words accepted between `CREATE` and the keyword, for dispatch only; the codec judges them. */
  readonly modifiers: readonly string[];
  /** One entry per tag the codec writes: the encoder's dispatch table. */
  readonly tags: { readonly [Tag in A["_tag"]]: true };
}

/** The MySQL statement kinds. */
export interface MysqlStatementMembers {
  readonly DATABASE: StatementMember<CreateDatabase>;
  readonly INDEX: StatementMember<CreateIndex>;
  readonly TABLE: StatementMember<CreateTable>;
  readonly VIEW: StatementMember<CreateView>;
}

/** Builds the statement kinds of the subset. */
export const mysqlStatementMembers = (codecs: {
  readonly createDatabase: Codec<CreateDatabase>;
  readonly createIndex: Codec<CreateIndex>;
  readonly createTable: Codec<CreateTable>;
  readonly createView: Codec<CreateView>;
}): MysqlStatementMembers => ({
  DATABASE: {
    codec: codecs.createDatabase,
    keywords: ["database", "schema"],
    modifiers: [],
    tags: { CreateDatabase: true },
  },
  INDEX: {
    codec: codecs.createIndex,
    keywords: ["index"],
    // FULLTEXT and SPATIAL are rejected by the CREATE INDEX codec with a message naming them.
    modifiers: ["fulltext", "spatial", "unique"],
    tags: { CreateIndex: true },
  },
  TABLE: {
    codec: codecs.createTable,
    keywords: ["table"],
    // Rejected by the CREATE TABLE codec with a message naming it.
    modifiers: ["temporary"],
    tags: { CreateTable: true },
  },
  VIEW: {
    codec: codecs.createView,
    // ALGORITHM and DEFINER may be followed by `=`, so they select the member, as SQL SECURITY
    // does; the CREATE VIEW codec rejects them and OR REPLACE with a message naming them.
    keywords: [...createViewKeywords],
    modifiers: [...createViewModifiers],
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
}

/** The next bare word at `cursor`, folded, and the cursor after it. */
const word = (cursor: Cursor): { readonly next: Cursor; readonly word: string } | undefined => {
  const { offset, source } = cursor;
  if (!/^[A-Za-z_]$/.test(source[offset] ?? "")) {
    return undefined;
  }
  let end = offset + 1;
  while (identifierCharacter.test(source[end] ?? "")) {
    end++;
  }
  return { next: { ...cursor, offset: end }, word: source.slice(offset, end).toLowerCase() };
};

/**
 * Builds one statement, without terminator, from a member record: it reads `CREATE`, the
 * modifiers of any member and a keyword, then runs that keyword's member from `CREATE`, so
 * errors keep their positions. An unknown keyword is a committed error, and a value whose
 * `_tag` no member claims fails to encode. A tag or keyword claimed twice throws a `TypeError`.
 */
export const statementRule = (
  members: MysqlStatementMembers,
  trivia: Codec<void>,
): Codec<Statement> => {
  const record = members as unknown as Readonly<Record<string, AnyStatementMember>>;
  const writers = new Map<string, AnyStatementMember["codec"]>();
  const readers = new Map<string, AnyStatementMember["codec"]>();
  const modifiers = new Set<string>();
  for (const member of Object.values(record)) {
    for (const modifier of member.modifiers) {
      modifiers.add(modifier);
    }
    for (const key of member.keywords) {
      if (readers.has(key)) {
        throw new TypeError(`statementRule found ${key} in two statement members`);
      }
      readers.set(key, member.codec);
    }
    for (const tag of Object.keys(member.tags)) {
      if (writers.has(tag)) {
        throw new TypeError(`statementRule found ${tag} in two statement members`);
      }
      writers.set(tag, member.codec);
    }
  }
  const keys = [...readers.keys()].map((key) => key.toUpperCase());
  const expected = `${keys.slice(0, -1).join(", ")} or ${keys.at(-1)} after CREATE (other statements are not supported)`;
  return make<Statement>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = (yield* trivia.decode(cursor)).next;
        const create = word(start);
        if (create?.word !== "create") {
          return yield* Effect.fail(parseError(start, "CREATE"));
        }
        let next = (yield* trivia.decode(create.next)).next;
        let found = word(next);
        while (found !== undefined && modifiers.has(found.word)) {
          next = (yield* trivia.decode(found.next)).next;
          found = word(next);
        }
        const codec = found === undefined ? undefined : readers.get(found.word);
        if (codec === undefined) {
          return yield* Effect.fail(parseError(next, expected, true));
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
