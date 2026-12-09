// The libSQL script runner (ADR 0017 Decision 5). `prepare` reads only the first statement of its
// text and libSQL exposes no `sourceSQL` (L11), so the script is split here, following the states
// of SQLite's `sqlite3_complete` (complete.c) over `@uncutsql/sqlite/tokens` trivia: a trigger body
// stays one statement. The envelope and pragmas are checked by statement keywords, with the rules
// and messages of `libs/sqlite-driver/src/script.ts`, then each body statement runs alone.
import { Effect } from "effect";

import { lowercaseAscii } from "@uncutsql/core/utils";
import { SqliteExecutionError } from "@uncutsql/sqlite-driver";
import type { SqliteConnection } from "@uncutsql/sqlite-driver";
import { skipSqliteTrivia } from "@uncutsql/sqlite/tokens";

/** Run a call into `libsql`, failing with its message. */
export const library = <A>(operation: () => A): Effect.Effect<A, SqliteExecutionError> =>
  Effect.try({
    catch: (cause) =>
      new SqliteExecutionError({ message: cause instanceof Error ? cause.message : String(cause) }),
    try: operation,
  });

/** A token of a statement: a bare word, a quoted name (`"`, `` ` ``, `[`), a string or a character. */
interface ScriptToken {
  readonly kind: "word" | "name" | "string" | "other";
  /** Words and names unquoted; strings and characters as written. */
  readonly value: string;
}

/** One statement of a script: its text, up to and including its `;`, and its tokens. */
export interface ScriptStatement {
  readonly sql: string;
  readonly tokens: readonly ScriptToken[];
}

const isIdentifierCharacter = (character: string): boolean =>
  /[A-Za-z0-9_$]/.test(character) || character.charCodeAt(0) >= 0x80;

/** `sqlite3_complete`'s token classes. */
type Token = "semi" | "ws" | "other" | "explain" | "create" | "temp" | "trigger" | "end";

/**
 * `sqlite3_complete`'s transitions: states INVALID, START, NORMAL, EXPLAIN, CREATE, TRIGGER, SEMI,
 * END, by token class. A statement ends when a `;` leads to START.
 */
const transitions: Readonly<Record<Token, readonly number[]>> = {
  create: [4, 4, 2, 4, 2, 5, 5, 5],
  end: [2, 2, 2, 2, 2, 5, 7, 5],
  explain: [3, 3, 2, 2, 2, 5, 5, 5],
  other: [2, 2, 2, 3, 2, 5, 5, 5],
  semi: [1, 1, 1, 1, 1, 6, 6, 1],
  temp: [2, 2, 2, 2, 4, 5, 5, 5],
  trigger: [2, 2, 2, 2, 5, 5, 5, 5],
  ws: [0, 1, 2, 3, 4, 5, 6, 7],
};

const keywordClass = (word: string): Token => {
  switch (word.toUpperCase()) {
    case "CREATE":
      return "create";
    case "END":
      return "end";
    case "EXPLAIN":
      return "explain";
    case "TEMP":
    case "TEMPORARY":
      return "temp";
    case "TRIGGER":
      return "trigger";
    default:
      return "other";
  }
};

const closers: Readonly<Record<string, string>> = { "'": "'", '"': '"', "[": "]", "`": "`" };

/** The statements of `sql`. Text after the last `;` that is not trivia is a last statement. */
export const splitScript = (sql: string): readonly ScriptStatement[] => {
  const statements: ScriptStatement[] = [];
  let state = 1;
  let start: number | undefined;
  let tokens: ScriptToken[] = [];
  let end = 0;
  let offset = 0;
  while (offset < sql.length) {
    const next = skipSqliteTrivia(sql, offset);
    if (next > offset) {
      state = transitions.ws[state]!;
      offset = next;
      continue;
    }
    const character = sql[offset]!;
    let kind: Token = "other";
    let token: ScriptToken;
    const tokenStart = offset;
    if (character === ";") {
      kind = "semi";
      token = { kind: "other", value: ";" };
      offset++;
    } else if (closers[character] !== undefined) {
      const closer = closers[character]!;
      let close = sql.indexOf(closer, offset + 1);
      // A doubled quote continues the token; `[` has no escape.
      while (closer !== "]" && close >= 0 && sql[close + 1] === closer) {
        close = sql.indexOf(closer, close + 2);
      }
      offset = close < 0 ? sql.length : close + 1;
      const body = sql.slice(tokenStart + 1, close < 0 ? sql.length : close);
      token =
        character === "'"
          ? { kind: "string", value: sql.slice(tokenStart, offset) }
          : {
              kind: "name",
              value: closer === "]" ? body : body.replaceAll(closer + closer, closer),
            };
    } else if (isIdentifierCharacter(character)) {
      while (offset < sql.length && isIdentifierCharacter(sql[offset]!)) {
        offset++;
      }
      const word = sql.slice(tokenStart, offset);
      kind = keywordClass(word);
      token = { kind: "word", value: word };
    } else {
      token = { kind: "other", value: character };
      offset++;
    }
    const previous = state;
    state = transitions[kind][state]!;
    if (kind === "semi" && state === 1) {
      if (start !== undefined) {
        statements.push({ sql: sql.slice(start, offset), tokens });
      }
      start = undefined;
      tokens = [];
      continue;
    }
    if (kind !== "semi" || previous >= 5) {
      start ??= tokenStart;
      tokens.push(token);
      end = offset;
    }
  }
  if (start !== undefined) {
    statements.push({ sql: sql.slice(start, end), tokens });
  }
  return statements;
};

const words = (tokens: readonly ScriptToken[]) =>
  tokens.map((token) => (token.kind === "word" ? token.value.toUpperCase() : undefined));

/** What the authorizer of `script.ts` would see first: the kind of a statement. */
type Classified =
  | { readonly explain: boolean; readonly kind: "transaction"; readonly name: string }
  | { readonly kind: "pragma"; readonly name: string; readonly value: string | undefined }
  | { readonly kind: "attach" }
  | { readonly kind: "other" };

const unquote = (token: ScriptToken | undefined): string | undefined =>
  token === undefined
    ? undefined
    : token.kind === "string"
      ? token.value.slice(1, -1).replaceAll("''", "'")
      : token.value;

export const classify = (statement: ScriptStatement): Classified => {
  let tokens = statement.tokens;
  let keywords = words(tokens);
  const explain = keywords[0] === "EXPLAIN";
  if (explain) {
    const skip = keywords[1] === "QUERY" && keywords[2] === "PLAN" ? 3 : 1;
    tokens = tokens.slice(skip);
    keywords = keywords.slice(skip);
  }
  switch (keywords[0]) {
    case "BEGIN":
      return { explain, kind: "transaction", name: "BEGIN" };
    case "COMMIT":
    case "END":
      return { explain, kind: "transaction", name: "COMMIT" };
    case "ROLLBACK":
      return keywords.includes("TO")
        ? { kind: "attach" }
        : { explain, kind: "transaction", name: "ROLLBACK" };
    case "ATTACH":
    case "DETACH":
    case "SAVEPOINT":
    case "RELEASE":
      return { kind: "attach" };
    case "PRAGMA": {
      const qualified = tokens[2]?.value === ".";
      const name = tokens[qualified ? 3 : 1];
      const rest = tokens.slice(qualified ? 4 : 2);
      const value =
        rest[0]?.value === "=" || rest[0]?.value === "("
          ? rest[1]?.value === "-" || rest[1]?.value === "+"
            ? `${rest[1].value}${rest[2]?.value ?? ""}`
            : unquote(rest[1])
          : undefined;
      return { kind: "pragma", name: lowercaseAscii(name?.value ?? ""), value };
    }
    default:
      return { kind: "other" };
  }
};

/** The applied history's tip, or `null` without a history table: re-read before `COMMIT`. */
const historyTip = (connection: SqliteConnection, historyName: string) =>
  library(() =>
    connection.get("SELECT 1 FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE", historyName)
      ? JSON.stringify(
          connection.get(
            `SELECT count(*) AS count, max(id) AS id, (SELECT sha256 FROM main."${historyName}" ORDER BY id DESC LIMIT 1) AS sha256 FROM main."${historyName}"`,
          ),
        )
      : "null",
  );

const refuse = (message: string) => Effect.fail(new SqliteExecutionError({ message }));

/**
 * Run the body of one migration script inside the driver's open transaction: its
 * `PRAGMA foreign_keys` / `BEGIN` … `COMMIT` envelope is checked, not run; the rest runs one
 * statement at a time. Fails with the reason of the first refused or failing statement.
 */
export const runScriptBody = (
  connection: SqliteConnection,
  sql: string,
  historyName: string,
): Effect.Effect<void, SqliteExecutionError> =>
  Effect.gen(function* () {
    const tip = yield* historyTip(connection, historyName);
    let phase: "before" | "body" | "after" = "before";
    for (const statement of splitScript(sql)) {
      const classified = classify(statement);
      if (classified.kind === "transaction") {
        if (phase === "before" && classified.name === "BEGIN") {
          phase = "body";
        } else if (phase === "body" && classified.name === "COMMIT") {
          if ((yield* historyTip(connection, historyName)) !== tip) {
            return yield* refuse("Migration SQL cannot access the applied-history table");
          }
          phase = "after";
        } else {
          return yield* refuse(
            "Migration scripts must contain exactly one BEGIN/COMMIT transaction",
          );
        }
        if (classified.explain) {
          return yield* refuse("EXPLAIN transaction statements are not supported");
        }
        continue;
      }
      if (classified.kind === "pragma") {
        const value = classified.value?.toUpperCase();
        if (
          classified.name === "foreign_keys" &&
          ((phase === "before" && (value === "OFF" || value === "0")) ||
            (phase === "after" && (value === "ON" || value === "1")))
        ) {
          continue;
        }
        if (!(phase === "body" && classified.name === "foreign_key_check")) {
          return yield* refuse("Unsupported PRAGMA in migration script");
        }
      } else if (phase !== "body") {
        return yield* refuse("Only foreign-key settings may appear outside the script transaction");
      } else if (classified.kind === "attach") {
        return yield* refuse(
          "Attached databases and savepoints are not supported by this executor",
        );
      } else if (
        statement.tokens.some(
          (token) =>
            (token.kind === "word" || token.kind === "name") &&
            lowercaseAscii(token.value) === historyName,
        )
      ) {
        return yield* refuse("Migration SQL cannot access the applied-history table");
      }
      yield* library(() => connection.run(statement.sql));
    }
    if (phase !== "after") {
      return yield* refuse("Migration script is missing its BEGIN/COMMIT envelope");
    }
  });
