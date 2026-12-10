// Splits a script into statements without preparing them, following the states of SQLite's
// `sqlite3_complete` (complete.c) over `@uncutsql/sqlite/tokens` trivia: a trigger body stays one
// statement.
import { skipSqliteTrivia } from "@uncutsql/sqlite/tokens";

/** A token of a statement: a bare word, a quoted name (`"`, `` ` ``, `[`), a string or a character. */
export interface ScriptToken {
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
