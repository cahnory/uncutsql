import { Effect } from "effect";

import { EncodeError, make, parseError, read } from "@uncutsql/codec";
import type { Codec, Cursor, Read, SourceNode } from "@uncutsql/codec";

import { identifierCharacter } from "../lexer/characters.ts";
import type { AlterTable } from "./alter-table.ts";
import type { CreateDatabase } from "./create-database.ts";
import type { CreateIndex } from "./create-index.ts";
import type { CreateTable } from "./create-table/types.ts";
import { createViewKeywords, createViewModifiers } from "./create-view.ts";
import type { CreateView } from "./create-view.ts";
import type { DataStatement, Delete, Insert, Truncate, Update } from "./data-statements.ts";
import type { AlterDatabase, DropDatabase } from "./database-changes.ts";
import type { DeclareExternalTable } from "./declare-external.ts";
import type { DropTable, DropView, RenameTable } from "./table-changes.ts";
import { notSupportedYet } from "./unsupported.ts";

/** A statement of a schema or migration document. */
export type Statement =
  | AlterDatabase
  | AlterTable
  | CreateDatabase
  | CreateIndex
  | CreateTable
  | CreateView
  | DataStatement
  | DeclareExternalTable
  | DropDatabase
  | DropTable
  | DropView
  | RenameTable;

/** A statement kind: the codec of the statements read after a verb and its keywords. */
export interface StatementMember<A extends { readonly _tag: string }> {
  /** Reads from the verb and writes the whole statement, without terminator. */
  readonly codec: Codec<A>;
  /**
   * The words after the verb (and its modifiers) that select this member, in lower case; none
   * when the verb alone selects it.
   */
  readonly keywords: readonly string[];
  /** Words accepted between the verb and the keyword, for dispatch only; the codec judges them. */
  readonly modifiers: readonly string[];
  /** One entry per tag the codec writes: the encoder's dispatch table. */
  readonly tags: { readonly [Tag in A["_tag"]]: true };
  /** The first word of the statement, in lower case; `create` when absent. */
  readonly verb?:
    | "alter"
    | "declare"
    | "delete"
    | "drop"
    | "insert"
    | "rename"
    | "truncate"
    | "update";
}

/** The MySQL statement kinds. */
export interface MysqlStatementMembers {
  readonly ALTER_DATABASE: StatementMember<AlterDatabase>;
  readonly ALTER_TABLE: StatementMember<AlterTable>;
  readonly DATABASE: StatementMember<CreateDatabase>;
  readonly DECLARE_EXTERNAL_TABLE: StatementMember<DeclareExternalTable>;
  readonly DELETE: StatementMember<Delete>;
  readonly DROP_DATABASE: StatementMember<DropDatabase>;
  readonly DROP_TABLE: StatementMember<DropTable>;
  readonly DROP_VIEW: StatementMember<DropView>;
  readonly INDEX: StatementMember<CreateIndex>;
  readonly INSERT: StatementMember<Insert>;
  readonly RENAME_TABLE: StatementMember<RenameTable>;
  readonly TABLE: StatementMember<CreateTable>;
  readonly TRUNCATE: StatementMember<Truncate>;
  readonly UPDATE: StatementMember<Update>;
  readonly VIEW: StatementMember<CreateView>;
}

/** Builds the statement kinds of the subset. */
export const mysqlStatementMembers = (codecs: {
  readonly alterDatabase: Codec<AlterDatabase>;
  readonly alterTable: Codec<AlterTable>;
  readonly createDatabase: Codec<CreateDatabase>;
  readonly createIndex: Codec<CreateIndex>;
  readonly createTable: Codec<CreateTable>;
  readonly createView: Codec<CreateView>;
  readonly declareExternalTable: Codec<DeclareExternalTable>;
  readonly delete: Codec<Delete>;
  readonly dropDatabase: Codec<DropDatabase>;
  readonly dropTable: Codec<DropTable>;
  readonly dropView: Codec<DropView>;
  readonly insert: Codec<Insert>;
  readonly renameTable: Codec<RenameTable>;
  readonly truncate: Codec<Truncate>;
  readonly update: Codec<Update>;
}): MysqlStatementMembers => ({
  ALTER_DATABASE: {
    codec: codecs.alterDatabase,
    keywords: ["database", "schema"],
    modifiers: [],
    tags: { AlterDatabase: true },
    verb: "alter",
  },
  ALTER_TABLE: {
    codec: codecs.alterTable,
    keywords: ["table"],
    modifiers: [],
    tags: { AlterTable: true },
    verb: "alter",
  },
  DATABASE: {
    codec: codecs.createDatabase,
    keywords: ["database", "schema"],
    modifiers: [],
    tags: { CreateDatabase: true },
  },
  DECLARE_EXTERNAL_TABLE: {
    codec: codecs.declareExternalTable,
    keywords: ["table"],
    modifiers: ["external"],
    tags: { DeclareExternalTable: true },
    verb: "declare",
  },
  DELETE: {
    codec: codecs.delete,
    keywords: [],
    modifiers: [],
    tags: { Delete: true },
    verb: "delete",
  },
  DROP_DATABASE: {
    codec: codecs.dropDatabase,
    keywords: ["database", "schema"],
    modifiers: [],
    tags: { DropDatabase: true },
    verb: "drop",
  },
  DROP_TABLE: {
    codec: codecs.dropTable,
    keywords: ["table"],
    // Rejected by the DROP TABLE codec with a message naming it.
    modifiers: ["temporary"],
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
    // FULLTEXT and SPATIAL are rejected by the CREATE INDEX codec with a message naming them.
    modifiers: ["fulltext", "spatial", "unique"],
    tags: { CreateIndex: true },
  },
  INSERT: {
    codec: codecs.insert,
    keywords: [],
    modifiers: [],
    tags: { Insert: true },
    verb: "insert",
  },
  RENAME_TABLE: {
    codec: codecs.renameTable,
    keywords: ["table"],
    modifiers: [],
    tags: { RenameTable: true },
    verb: "rename",
  },
  TABLE: {
    codec: codecs.createTable,
    keywords: ["table"],
    // Rejected by the CREATE TABLE codec with a message naming it.
    modifiers: ["temporary"],
    tags: { CreateTable: true },
  },
  TRUNCATE: {
    codec: codecs.truncate,
    keywords: [],
    modifiers: [],
    tags: { Truncate: true },
    verb: "truncate",
  },
  UPDATE: {
    codec: codecs.update,
    keywords: [],
    modifiers: [],
    tags: { Update: true },
    verb: "update",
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
  readonly verb?: string;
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
 * Builds one statement, without terminator, from a member record: it reads a verb, the
 * modifiers of the verb's members and a keyword, then runs that keyword's member from the verb,
 * so errors keep their positions; a member without keywords is selected by its verb alone. An
 * unknown keyword after `CREATE`, and any other verb or
 * object, are committed errors, and a value whose `_tag` no member claims fails to encode. A tag,
 * or a keyword of one verb, claimed twice throws a `TypeError`.
 */
export const statementRule = (
  members: MysqlStatementMembers,
  trivia: Codec<void>,
): Codec<Statement> => {
  const record = members as unknown as Readonly<Record<string, AnyStatementMember>>;
  const writers = new Map<string, AnyStatementMember["codec"]>();
  const verbs = new Map<
    string,
    { readonly modifiers: Set<string>; readonly readers: Map<string, AnyStatementMember["codec"]> }
  >();
  const alone = new Map<string, AnyStatementMember["codec"]>();
  for (const member of Object.values(record)) {
    const verb = member.verb ?? "create";
    if (member.keywords.length === 0) {
      if (alone.has(verb)) {
        // oxlint-disable-next-line workspace/no-throw -- grammar construction from a code-authored member record; a shared verb is a bug in our grammar
        throw new TypeError(`statementRule found ${verb} in two statement members`);
      }
      alone.set(verb, member.codec);
    }
    const entry = verbs.get(verb) ?? { modifiers: new Set(), readers: new Map() };
    verbs.set(verb, entry);
    for (const modifier of member.modifiers) {
      entry.modifiers.add(modifier);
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
  const keys = [...(verbs.get("create")?.readers.keys() ?? [])].map((key) => key.toUpperCase());
  const expected = `${keys.slice(0, -1).join(", ")} or ${keys.at(-1)} after CREATE (other statements are not supported yet)`;
  return make<Statement>({
    decode: (cursor) =>
      Effect.gen(function* () {
        const start = (yield* trivia.decode(cursor)).next;
        const first = word(start);
        if (first === undefined) {
          return yield* Effect.fail(parseError(start, "CREATE"));
        }
        const single = alone.get(first.word);
        if (single !== undefined) {
          return (yield* single.decode(start)) as Read<Statement>;
        }
        const verb = verbs.get(first.word);
        let next = (yield* trivia.decode(first.next)).next;
        let found = word(next);
        const modifiers: string[] = [];
        while (found !== undefined && verb?.modifiers.has(found.word)) {
          modifiers.push(found.word);
          next = (yield* trivia.decode(found.next)).next;
          found = word(next);
        }
        const codec = found === undefined ? undefined : verb?.readers.get(found.word);
        if (codec === undefined) {
          if (first.word === "create") {
            return yield* Effect.fail(parseError(next, expected, true));
          }
          const subject = [first.word, ...modifiers, ...(found === undefined ? [] : [found.word])]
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
 * statements. Each statement is written followed by `;`, one per line. Generic over the tagged
 * statement type, so an internal wider statement codec reuses the document loop; the runtime body
 * is unchanged.
 */
export const schemaRule = <A extends { readonly _tag: string }>(
  statement: Codec<A>,
  trivia: Codec<void>,
): Codec<readonly A[]> =>
  make<readonly A[]>({
    decode: (cursor) =>
      Effect.gen(function* () {
        let next = (yield* trivia.decode(cursor)).next;
        const statements: A[] = [];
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
        for (const value of statements as readonly A[]) {
          parts.push(`${yield* statement.encode(value)};`);
        }
        return parts.join("\n");
      }),
  });
