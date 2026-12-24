// The script protocol of ADR 0004 Decision 3: split, envelope, allowlist and reserved names. This
// targets trusted, checksummed, generated migrations; it is not a sandbox for arbitrary SQL.
import { Effect, Result } from "effect";

import { dialect } from "@uncutsql/postgresql";
import type {
  AlterSubscriptionParameters,
  AlterSubscriptionPublications,
  CreateSubscription,
} from "@uncutsql/postgresql";
import { skipPostgresTrivia } from "@uncutsql/postgresql/tokens";

import { PostgresExecutionError } from "./error.ts";
import { historySchema } from "./inspect.ts";
import type { ObjectName, StepTarget } from "./progress.ts";

type Token =
  /** An unquoted key word or identifier, folded to lower case. */
  | { readonly end: number; readonly kind: "word"; readonly start: number; readonly value: string }
  /** A double-quoted identifier, unescaped. */
  | {
      readonly end: number;
      readonly kind: "quoted";
      readonly start: number;
      readonly value: string;
    }
  /** A string or dollar-quoted constant. */
  | { readonly end: number; readonly kind: "string"; readonly start: number }
  /** A number, an operator character or a punctuation mark. */
  | {
      readonly end: number;
      readonly kind: "symbol";
      readonly start: number;
      readonly value: string;
    };

interface Statement {
  readonly number: number;
  readonly sql: string;
  readonly tokens: readonly Token[];
}

/** One statement of a migration script, numbered from 1 over the whole script. */
export interface ScriptStatement {
  readonly number: number;
  readonly sql: string;
}

/** A script that fails the protocol: "Invalid migration script: <reason>". */
const invalid = (reason: string) =>
  new PostgresExecutionError({ message: `Invalid migration script: ${reason}` });

const word = /[A-Za-z_\u0080-￿][A-Za-z0-9_$\u0080-￿]*/y;
const number = /[0-9][A-Za-z0-9_.]*/y;
const dollarTag = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

const match = (pattern: RegExp, source: string, offset: number): string | undefined => {
  pattern.lastIndex = offset;
  return pattern.exec(source)?.[0];
};

/**
 * The offset after the quoted token opened at `start`, or undefined when it is unterminated; a
 * doubled quote is an escaped quote.
 */
const quotedEnd = (
  source: string,
  start: number,
  quote: string,
  backslash: boolean,
): number | undefined => {
  let offset = start + 1;
  while (offset < source.length) {
    const char = source[offset];
    if (backslash && char === "\\") {
      offset += 2;
    } else if (char === quote) {
      if (source[offset + 1] !== quote) {
        return offset + 1;
      }
      offset += 2;
    } else {
      offset++;
    }
  }
  return undefined;
};

const unterminated = (quote: string, start: number) =>
  Effect.fail(
    invalid(
      `unterminated ${quote === '"' ? "quoted identifier" : "string literal"} at offset ${start}`,
    ),
  );

/** The index of the key word after `CREATE`, past an optional `OR REPLACE`. */
const afterOrReplace = (tokens: readonly Token[]): number =>
  wordAt(tokens, 1) === "or" && wordAt(tokens, 2) === "replace" ? 3 : 1;

/** Whether `tokens` start `CREATE [OR REPLACE] FUNCTION` or `PROCEDURE`. */
const createsRoutine = (tokens: readonly Token[]): boolean => {
  const kind = wordAt(tokens, afterOrReplace(tokens));
  return wordAt(tokens, 0) === "create" && (kind === "function" || kind === "procedure");
};

/**
 * Splits a script into statements at the semicolons outside comments, strings, identifiers and
 * parentheses. The semicolons of a `BEGIN ATOMIC … END` body belong to the routine, as `psql`
 * reads them (`CASE … END` nests inside it). So do the semicolons inside parentheses, such as the
 * actions of a multi-action `CREATE RULE … DO (…)`.
 */
const split = (source: string): Effect.Effect<readonly Statement[], PostgresExecutionError> => {
  const statements: Statement[] = [];
  let tokens: Token[] = [];
  let parenDepth = 0;
  const flush = () => {
    if (tokens.length > 0) {
      statements.push({
        number: statements.length + 1,
        sql: source.slice(tokens[0]!.start, tokens.at(-1)!.end),
        tokens,
      });
    }
    tokens = [];
    parenDepth = 0;
  };
  let offset = 0;
  let atomicDepth = 0;
  while ((offset = skipPostgresTrivia(source, offset)) < source.length) {
    const start = offset;
    const char = source[start]!;
    if (source.startsWith("/*", start)) {
      return Effect.fail(invalid(`unterminated block comment at offset ${start}`));
    }
    if (char === ";" && atomicDepth === 0 && parenDepth === 0) {
      flush();
      offset++;
      continue;
    }
    const name = match(word, source, start);
    if (name !== undefined) {
      if ((name === "E" || name === "e") && source[start + 1] === "'") {
        const end = quotedEnd(source, start + 1, "'", true);
        if (end === undefined) {
          return unterminated("'", start + 1);
        }
        offset = end;
        tokens.push({ end: offset, kind: "string", start });
      } else {
        offset = start + name.length;
        const lower = name.toLowerCase();
        tokens.push({ end: offset, kind: "word", start, value: lower });
        if (atomicDepth > 0) {
          atomicDepth += lower === "case" ? 1 : lower === "end" ? -1 : 0;
        } else if (
          lower === "atomic" &&
          wordAt(tokens, tokens.length - 2) === "begin" &&
          createsRoutine(tokens)
        ) {
          atomicDepth = 1;
        }
      }
    } else if (char === "'") {
      const end = quotedEnd(source, start, "'", false);
      if (end === undefined) {
        return unterminated("'", start);
      }
      offset = end;
      tokens.push({ end: offset, kind: "string", start });
    } else if (char === '"') {
      const end = quotedEnd(source, start, '"', false);
      if (end === undefined) {
        return unterminated('"', start);
      }
      offset = end;
      tokens.push({
        end: offset,
        kind: "quoted",
        start,
        value: source.slice(start + 1, offset - 1).replaceAll('""', '"'),
      });
    } else if (char === "$" && match(dollarTag, source, start) !== undefined) {
      const tag = match(dollarTag, source, start)!;
      const close = source.indexOf(tag, start + tag.length);
      if (close < 0) {
        return Effect.fail(invalid(`unterminated dollar-quoted string at offset ${start}`));
      }
      offset = close + tag.length;
      tokens.push({ end: offset, kind: "string", start });
    } else {
      const digits = match(number, source, start);
      offset = start + (digits?.length ?? 1);
      tokens.push({ end: offset, kind: "symbol", start, value: source.slice(start, offset) });
      if (char === "(") {
        parenDepth++;
      } else if (char === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
      }
    }
  }
  flush();
  return Effect.succeed(statements);
};

const guardTable = "__uncutsql_drop_guard";
const historyTable = "__uncutsql_migrations";
const reservedPrefix = "__uncutsql_";
/** The temporary names of a migration's old objects (ADR 0047 Decision 3). */
const temporaryPrefix = "__uncutsql_old_";

const wordAt = (tokens: readonly Token[], index: number): string | undefined => {
  const token = tokens[index];
  return token?.kind === "word" ? token.value : undefined;
};

const isGuardName = (token: Token | undefined) =>
  token?.kind === "quoted" && token.value === guardTable;

const isTempGuard = (tokens: readonly Token[], index: number) =>
  wordAt(tokens, index) === "pg_temp" &&
  tokens[index + 1]?.kind === "symbol" &&
  (tokens[index + 1] as { value: string }).value === "." &&
  isGuardName(tokens[index + 2]);

/**
 * The offset of the guard table's name when the statement is one of Decision 4's drop-guard forms:
 * `CREATE TEMPORARY TABLE "__uncutsql_drop_guard" …`, `INSERT INTO pg_temp."__uncutsql_drop_guard"
 * …` or exactly `DROP TABLE pg_temp."__uncutsql_drop_guard"`.
 */
const guardIndex = (tokens: readonly Token[]): number | undefined => {
  const [first, second, third] = [0, 1, 2].map((index) => wordAt(tokens, index));
  if (first === "create" && second === "temporary" && third === "table" && isGuardName(tokens[3])) {
    return 3;
  }
  if (first === "insert" && second === "into" && isTempGuard(tokens, 2)) {
    return 4;
  }
  if (first === "drop" && second === "table" && isTempGuard(tokens, 2) && tokens.length === 5) {
    return 4;
  }
  return undefined;
};

/**
 * The `COMMENT ON` target kinds of one word; {@link commentWords} are the multi-word ones. Every kind
 * `generate` writes is here, and `ROLE`, `DATABASE` and `TABLESPACE` (ADR 0074 Decision 11.1);
 * `LARGE OBJECT` is not.
 */
const commentKinds: ReadonlySet<string> = new Set([
  "aggregate",
  "cast",
  "collation",
  "column",
  "constraint",
  "conversion",
  "database",
  "domain",
  "extension",
  "function",
  "index",
  "language",
  "operator",
  "policy",
  "procedure",
  "publication",
  "role",
  "routine",
  "rule",
  "schema",
  "sequence",
  "server",
  "statistics",
  "subscription",
  "table",
  "tablespace",
  "transform",
  "trigger",
  "type",
  "view",
]);

/**
 * The kinds `SECURITY LABEL ON` accepts that replay models (ADR 0073 Decision 13): the one-word
 * kinds of {@link commentKinds} that can be labelled, `ROLE`, `DATABASE` and `TABLESPACE` included.
 * `LARGE OBJECT` is not here: replay refuses it with `OpaqueStatement`.
 */
const labelKinds: ReadonlySet<string> = new Set([
  "aggregate",
  "column",
  "database",
  "domain",
  "function",
  "language",
  "procedure",
  "publication",
  "role",
  "routine",
  "schema",
  "sequence",
  "subscription",
  "table",
  "tablespace",
  "type",
  "view",
]);

/** The multi-word `SECURITY LABEL ON` target kinds, as their lowercase words. */
const labelWords: readonly (readonly string[])[] = [
  ["event", "trigger"],
  ["foreign", "table"],
  ["materialized", "view"],
  // ADR 0073 Decision 13: `PROCEDURAL LANGUAGE` is `LANGUAGE`, which replay models.
  ["procedural", "language"],
];

/** The multi-word `COMMENT ON` target kinds, as their lowercase words (`generate` writes each). */
const commentWords: readonly (readonly string[])[] = [
  ["access", "method"],
  ["event", "trigger"],
  ["foreign", "data", "wrapper"],
  ["foreign", "table"],
  ["materialized", "view"],
  ["operator", "class"],
  ["operator", "family"],
  ["procedural", "language"],
  ["text", "search", "configuration"],
  ["text", "search", "dictionary"],
  ["text", "search", "parser"],
  ["text", "search", "template"],
];

const isSymbol = (token: Token | undefined, value: string) =>
  token?.kind === "symbol" && token.value === value;

/** `CREATE`, `ALTER` or `DROP` `ROLE | USER | GROUP`, `USER MAPPING` included. */
const isRoleStatement = (tokens: readonly Token[]): boolean =>
  ["role", "user", "group"].includes(wordAt(tokens, 1) ?? "");

/**
 * Whether the leading key words are allowed (Decision 3, step 3). The allowlist only checks those
 * key words: finalize's parse is the full check of the rest of the statement.
 */
const allowed = (tokens: readonly Token[]): boolean => {
  if (isSymbol(tokens[0], "(")) {
    return true;
  }
  const [first, second, third, fourth] = [0, 1, 2, 3].map((index) => wordAt(tokens, index));
  switch (first) {
    case "create":
      return (
        isRoleStatement(tokens) ||
        // ADR 0026 Decision 6: extensions are created, updated and dropped.
        second === "extension" ||
        second === "schema" ||
        second === "sequence" ||
        second === "table" ||
        // ADR 0046 Decision 2.1: the persistence prefixes of `CREATE TABLE` in PostgreSQL's grammar,
        // which sequences share (PGO-13-3): a temporary sequence is outside the structure.
        ((second === "temporary" || second === "temp" || second === "unlogged") &&
          third === "table") ||
        (second === "unlogged" && third === "sequence") ||
        ((second === "temporary" || second === "temp") && third === "sequence") ||
        ((second === "global" || second === "local") &&
          (third === "temporary" || third === "temp") &&
          (fourth === "table" || fourth === "sequence")) ||
        // ADR 0028 Decision 4: enum types are created, altered and dropped.
        second === "type" ||
        // ADR 0046 Decision 2.1: domains and collations, as the dialect parses them.
        second === "domain" ||
        second === "collation" ||
        // ADR 0061 Decision 14.2: extended statistics are created, altered and dropped.
        second === "statistics" ||
        // ADR 0061 Decision 3: `OR REPLACE`, the persistence prefixes (as for tables) and `RECURSIVE`.
        createsView(tokens) ||
        // PGO-13-3: aggregates, rules and event triggers are created, altered and dropped.
        second === "aggregate" ||
        second === "rule" ||
        second === "policy" ||
        (second === "event" && third === "trigger") ||
        createsReplaceable(tokens) ||
        // ADR 0073 Decision 6.1: `CREATE [OR REPLACE] [TRUSTED] [PROCEDURAL] LANGUAGE`.
        createsLanguage(tokens) ||
        // ADR 0073 Decision 6.3: `CREATE ACCESS METHOD`.
        (second === "access" && third === "method") ||
        // ADR 0073 Decisions 3.1 and 4.1: `CREATE OPERATOR [CLASS | FAMILY]`.
        isOperatorStatement(tokens) ||
        // ADR 0073 Decision 5.1: `CREATE CAST`.
        second === "cast" ||
        // ADR 0073 Decision 5.4: `CREATE [DEFAULT] CONVERSION`.
        second === "conversion" ||
        (second === "default" && third === "conversion") ||
        // ADR 0073 Decision 7: `CREATE TEXT SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION`.
        isTextSearchStatement(tokens) ||
        // ADR 0073 Decision 8: `CREATE FOREIGN DATA WRAPPER | SERVER | USER MAPPING`.
        isForeignDataStatement(tokens) ||
        // ADR 0073 Decision 9: `CREATE FOREIGN TABLE`.
        isForeignTableStatement(tokens) ||
        // ADR 0073 Decisions 11 and 12: `CREATE PUBLICATION` and `CREATE SUBSCRIPTION` (the forms
        // that need a slot are refused by `transactionRefusal`).
        second === "publication" ||
        second === "subscription" ||
        (second === "materialized" && third === "view") ||
        (second === "index" && third !== "concurrently") ||
        (second === "unique" && third === "index" && fourth !== "concurrently")
      );
    case "drop":
      return (
        isRoleStatement(tokens) ||
        // ADR 0074 Decision 11.1.
        second === "owned" ||
        second === "extension" ||
        second === "schema" ||
        second === "sequence" ||
        second === "table" ||
        second === "type" ||
        second === "domain" ||
        second === "collation" ||
        second === "view" ||
        second === "function" ||
        second === "procedure" ||
        second === "routine" ||
        second === "trigger" ||
        second === "aggregate" ||
        second === "rule" ||
        second === "policy" ||
        (second === "event" && third === "trigger") ||
        second === "statistics" ||
        second === "language" ||
        (second === "procedural" && third === "language") ||
        (second === "access" && third === "method") ||
        second === "conversion" ||
        isOperatorStatement(tokens) ||
        isTextSearchStatement(tokens) ||
        isForeignDataStatement(tokens) ||
        isForeignTableStatement(tokens) ||
        // ADR 0073 Decision 11: `DROP PUBLICATION`; `DROP SUBSCRIPTION` is refused by
        // `transactionRefusal`.
        second === "publication" ||
        second === "subscription" ||
        // ADR 0073 Decision 5.1: `DROP CAST`.
        second === "cast" ||
        second === "transform" ||
        (second === "materialized" && third === "view") ||
        (second === "index" && third !== "concurrently")
      );
    case "alter":
      return (
        isRoleStatement(tokens) ||
        // ADR 0074 Decision 11.1 (`SET TABLESPACE` is refused by `transactionRefusal`).
        (second === "default" && third === "privileges") ||
        second === "database" ||
        second === "tablespace" ||
        second === "extension" ||
        second === "schema" ||
        // ADR 0056 Decision 2.4: changed index properties.
        second === "index" ||
        // ADR 0061 Decision 10.1: `ALTER TRIGGER … RENAME TO` and `[NO] DEPENDS ON EXTENSION`.
        second === "trigger" ||
        // PGO-13-3: aggregates, rules, policies and event triggers.
        second === "aggregate" ||
        second === "rule" ||
        second === "policy" ||
        (second === "event" && third === "trigger") ||
        (second === "table" && !detachesConcurrently(tokens)) ||
        second === "sequence" ||
        second === "type" ||
        second === "domain" ||
        second === "collation" ||
        // ADR 0061 Decision 3.5: every form of `ALTER VIEW`.
        second === "view" ||
        // ADR 0061 Decision 5: every form of `ALTER MATERIALIZED VIEW`, `ALL IN TABLESPACE` included.
        (second === "materialized" && third === "view") ||
        // ADR 0061 Decision 7: `ALTER FUNCTION`, `ALTER PROCEDURE` and `ALTER ROUTINE`.
        second === "function" ||
        second === "procedure" ||
        second === "routine" ||
        // ADR 0061 Decision 14.2: `ALTER STATISTICS … SET STATISTICS`, `OWNER TO`, `RENAME TO`, `SET SCHEMA`.
        second === "statistics" ||
        // ADR 0073 Decision 6.1: `ALTER [PROCEDURAL] LANGUAGE`.
        second === "language" ||
        (second === "procedural" && third === "language") ||
        // ADR 0073 Decision 5.4: `ALTER CONVERSION`.
        second === "conversion" ||
        // ADR 0073 Decisions 3.1 and 4.2: `ALTER OPERATOR [CLASS | FAMILY]`.
        isOperatorStatement(tokens) ||
        // ADR 0073 Decision 7: `ALTER TEXT SEARCH …`.
        isTextSearchStatement(tokens) ||
        // ADR 0073 Decision 8: `ALTER FOREIGN DATA WRAPPER | SERVER | USER MAPPING`.
        isForeignDataStatement(tokens) ||
        // ADR 0073 Decision 9: `ALTER FOREIGN TABLE`.
        isForeignTableStatement(tokens) ||
        // ADR 0073 Decisions 11 and 12: `ALTER PUBLICATION`, every form, and `ALTER SUBSCRIPTION`
        // (the forms that need the publisher are refused by `transactionRefusal`).
        second === "publication" ||
        second === "subscription"
      );
    // ADR 0061 Decision 5.5: `REFRESH MATERIALIZED VIEW [CONCURRENTLY]` runs in the transaction.
    case "refresh":
      return second === "materialized" && third === "view";
    case "lock":
      return second === "table";
    // ADR 0046 Decision 2.1: every data form the dialect parses: `SELECT … INTO`, data-modifying
    // `WITH`, `RETURNING`, `MERGE` and every `TRUNCATE` form.
    case "insert":
      return second === "into";
    case "update":
      return true;
    case "delete":
      return second === "from";
    case "merge":
      return second === "into";
    case "truncate":
      return tokens.length > 1;
    case "select":
    case "table":
    case "values":
    case "with":
      return true;
    // ADR 0074 Decision 11.1: `finalize`'s parse is the full check of the form.
    case "reassign":
      return second === "owned";
    case "grant":
    case "revoke":
      return true;
    case "comment":
      // ADR 0029 Decision 3 and ADR 0061 Decision 14.1: the target kinds of its Decision 1 and the
      // kinds `generate` writes. Of the shared objects, not large objects.
      return (
        second === "on" &&
        (commentKinds.has(third ?? "") ||
          commentWords.some((words) =>
            words.every((word, index) => wordAt(tokens, 2 + index) === word),
          ))
      );
    case "security": {
      // ADR 0073 Decision 13: `SECURITY LABEL [FOR provider] ON kind …`; of the shared objects,
      // not large objects.
      const on = third === "for" ? 4 : 2;
      return (
        second === "label" &&
        wordAt(tokens, on) === "on" &&
        (labelKinds.has(wordAt(tokens, on + 1) ?? "") ||
          labelWords.some((words) =>
            words.every((word, index) => wordAt(tokens, on + 1 + index) === word),
          ))
      );
    }
    default:
      return false;
  }
};

/**
 * Whether the statement is `CREATE [OR REPLACE] [[GLOBAL | LOCAL] TEMP | TEMPORARY] [RECURSIVE]
 * VIEW`: the prefixes are PostgreSQL's, and a temporary view is outside the structure as a
 * temporary table is. `finalize`'s parse is the full check of the rest.
 */
const createsView = (tokens: readonly Token[]): boolean => {
  const words = [1, 2, 3, 4, 5, 6].map((index) => wordAt(tokens, index));
  let at = 0;
  const skip = (...options: readonly (readonly string[])[]) => {
    for (const option of options) {
      if (option.every((word, index) => words[at + index] === word)) {
        at += option.length;
        return;
      }
    }
  };
  skip(["or", "replace"]);
  skip(["global"], ["local"]);
  skip(["temporary"], ["temp"]);
  skip(["recursive"]);
  return words[at] === "view";
};

/**
 * Whether the statement is `CREATE [OR REPLACE] AGGREGATE | RULE | [CONSTRAINT] TRIGGER | FUNCTION |
 * PROCEDURE`, the kinds PostgreSQL takes `OR REPLACE` for (PGO-08-1 models it for triggers). The
 * prefix is read as {@link afterOrReplace} reads it, as `createsView` does for views.
 */
const createsReplaceable = (tokens: readonly Token[]): boolean => {
  const at = afterOrReplace(tokens);
  const kind = wordAt(tokens, at);
  return (
    kind === "aggregate" ||
    kind === "rule" ||
    kind === "trigger" ||
    kind === "function" ||
    kind === "procedure" ||
    // ADR 0073 Decision 6.4: `CREATE [OR REPLACE] TRANSFORM`.
    kind === "transform" ||
    (kind === "constraint" && wordAt(tokens, at + 1) === "trigger")
  );
};

/**
 * Whether the statement is `CREATE`, `ALTER` or `DROP OPERATOR`, `OPERATOR CLASS` or `OPERATOR
 * FAMILY` (ADR 0073 Decisions 3.1, 4.1 and 4.2).
 */
const isOperatorStatement = (tokens: readonly Token[]): boolean => wordAt(tokens, 1) === "operator";

/**
 * Whether the statement is `CREATE`, `ALTER` or `DROP` of a foreign data wrapper, a server or a user
 * mapping (ADR 0073 Decision 8).
 */
const isForeignDataStatement = (tokens: readonly Token[]): boolean =>
  (wordAt(tokens, 1) === "foreign" &&
    wordAt(tokens, 2) === "data" &&
    wordAt(tokens, 3) === "wrapper") ||
  wordAt(tokens, 1) === "server" ||
  (wordAt(tokens, 1) === "user" && wordAt(tokens, 2) === "mapping");

/**
 * Whether the statement is `CREATE`, `ALTER` or `DROP FOREIGN TABLE` (ADR 0073 Decision 9);
 * `IMPORT FOREIGN SCHEMA` is not allowed.
 */
const isForeignTableStatement = (tokens: readonly Token[]): boolean =>
  wordAt(tokens, 1) === "foreign" && wordAt(tokens, 2) === "table";

/**
 * Whether the statement is `CREATE`, `ALTER` or `DROP TEXT SEARCH` of a parser, template, dictionary
 * or configuration (ADR 0073 Decision 7).
 */
const isTextSearchStatement = (tokens: readonly Token[]): boolean => {
  const kind = wordAt(tokens, 3);
  return (
    wordAt(tokens, 1) === "text" &&
    wordAt(tokens, 2) === "search" &&
    (kind === "parser" || kind === "template" || kind === "dictionary" || kind === "configuration")
  );
};

/** Whether the statement is `CREATE [OR REPLACE] [TRUSTED] [PROCEDURAL] LANGUAGE` (ADR 0073 Decision 6.1). */
const createsLanguage = (tokens: readonly Token[]): boolean => {
  let at = afterOrReplace(tokens);
  if (wordAt(tokens, at) === "trusted") {
    at += 1;
  }
  if (wordAt(tokens, at) === "procedural") {
    at += 1;
  }
  return wordAt(tokens, at) === "language";
};

const isIdentifier = (token: Token | undefined) =>
  token?.kind === "word" || token?.kind === "quoted";

/**
 * Whether the statement is `ALTER TABLE … DETACH PARTITION name CONCURRENTLY` or `… FINALIZE`
 * (ADR 0056 Decisions 5.6 and 5.11): PostgreSQL cannot run them in a transaction block. A quoted
 * identifier is never the keyword, and a partition named `finalize` is followed by no keyword.
 */
const detachesConcurrently = (tokens: readonly Token[]): boolean => {
  for (const [index, token] of tokens.entries()) {
    if (
      token.kind === "word" &&
      token.value === "detach" &&
      wordAt(tokens, index + 1) === "partition" &&
      isIdentifier(tokens[index + 2])
    ) {
      const next = isSymbol(tokens[index + 3], ".") ? index + 5 : index + 3;
      const mode = wordAt(tokens, next);
      return mode === "concurrently" || mode === "finalize";
    }
  }
  return false;
};

/**
 * Whether the statement may follow `COMMIT` (ADR 0030 Decision 4): exactly `CREATE [UNIQUE] INDEX
 * CONCURRENTLY name ON …`, `DROP INDEX CONCURRENTLY schema.name` or `COMMENT ON INDEX …`.
 */
const allowedStep = (tokens: readonly Token[]): boolean => {
  const [first, second, third] = [0, 1, 2].map((index) => wordAt(tokens, index));
  if (first === "comment") {
    return second === "on" && third === "index";
  }
  if (first === "drop") {
    const dot = tokens[4];
    return (
      second === "index" &&
      third === "concurrently" &&
      tokens.length === 6 &&
      isIdentifier(tokens[3]) &&
      dot?.kind === "symbol" &&
      dot.value === "." &&
      isIdentifier(tokens[5])
    );
  }
  const index = second === "unique" ? 2 : 1;
  return (
    first === "create" &&
    wordAt(tokens, index) === "index" &&
    wordAt(tokens, index + 1) === "concurrently" &&
    isIdentifier(tokens[index + 2]) &&
    // Refuses IF NOT EXISTS and an unnamed index.
    wordAt(tokens, index + 3) === "on"
  );
};

/**
 * A step as it runs inside a transaction (ADR 0032 Decision 2): without its `CONCURRENTLY` key
 * word, at the position {@link allowedStep} checks. `COMMENT ON INDEX` is unchanged.
 */
export const transactionalStep = ({
  sql,
}: ScriptStatement): Effect.Effect<string, PostgresExecutionError> =>
  Effect.map(split(sql), ([statement]) => {
    const { tokens } = statement!;
    if (wordAt(tokens, 0) === "comment") {
      return sql;
    }
    const concurrently = tokens[wordAt(tokens, 1) === "unique" ? 3 : 2]!;
    return sql.slice(0, concurrently.start) + sql.slice(concurrently.end);
  });

/** The name at `index`, qualified or in `public` (the steps' `search_path`), and the next index. */
const qualifiedAt = (tokens: readonly Token[], index: number): [ObjectName, number] => {
  const first = tokens[index] as { readonly value: string };
  const dot = tokens[index + 1];
  if (dot?.kind === "symbol" && dot.value === "." && isIdentifier(tokens[index + 2])) {
    return [
      {
        name: (tokens[index + 2] as { readonly value: string }).value,
        schema: first.value,
      },
      index + 3,
    ];
  }
  return [{ name: first.value, schema: "public" }, index + 1];
};

/** The text of a standard string constant, or undefined for another form. */
const standardString = (text: string): string | undefined =>
  text.startsWith("'") ? text.slice(1, -1).replaceAll("''", "'") : undefined;

/** The index a step checked by {@link allowedStep} names (ADR 0030 Decision 5). */
const stepTarget = ({ sql, tokens }: Statement): StepTarget => {
  const [first, second] = [0, 1].map((index) => wordAt(tokens, index));
  if (first === "drop") {
    return { index: qualifiedAt(tokens, 3)[0], kind: "drop" };
  }
  if (first === "comment") {
    const [index, next] = qualifiedAt(tokens, 3);
    const value = tokens[next + 1];
    const text =
      value?.kind === "string"
        ? standardString(sql.slice(value.start - tokens[0]!.start, value.end - tokens[0]!.start))
        : wordAt(tokens, next + 1) === "null"
          ? null
          : undefined;
    // An empty comment removes the comment.
    return { comment: text === "" ? null : text, index, kind: "comment" };
  }
  const name = tokens[second === "unique" ? 4 : 3] as {
    readonly value: string;
  };
  const on = second === "unique" ? 5 : 4;
  const [table] = qualifiedAt(tokens, wordAt(tokens, on + 1) === "only" ? on + 2 : on + 1);
  return {
    index: { name: name.value, schema: table.schema },
    kind: "create",
    table,
  };
};

const nameAt = (tokens: readonly Token[], index: number): string | undefined => {
  const token = tokens[index];
  return token?.kind === "word" || token?.kind === "quoted" ? token.value : undefined;
};

/** Whether a `VERSION` clause follows the name of a `CREATE EXTENSION`, from `index`. */
const hasVersion = (tokens: readonly Token[], index: number): boolean => {
  for (let offset = index; offset < tokens.length; offset++) {
    const keyword = wordAt(tokens, offset);
    if (keyword === "version") {
      return true;
    }
    // A schema may itself be named `version`.
    if (keyword === "schema") {
      offset++;
    }
  }
  return false;
};

/**
 * The extensions whose version the scripts, in order, leave pinned (ADR 0033 Decision 1): the
 * last `CREATE EXTENSION` of the name has `VERSION`, or an `ALTER EXTENSION … UPDATE TO` follows
 * it. `DROP EXTENSION` clears the pin.
 */
export const pinnedExtensions = (
  scripts: readonly Script[],
): Effect.Effect<ReadonlySet<string>, PostgresExecutionError> =>
  Effect.gen(function* () {
    const pinned = new Set<string>();
    for (const { sql } of scripts.flatMap(({ body }) => body)) {
      const { tokens } = (yield* split(sql))[0]!;
      const verb = wordAt(tokens, 0);
      if (wordAt(tokens, 1) !== "extension") {
        continue;
      }
      const index = wordAt(tokens, 2) !== "if" ? 2 : verb === "create" ? 5 : 4;
      const name = nameAt(tokens, index);
      if (name === undefined) {
        continue;
      }
      if (verb === "create") {
        if (hasVersion(tokens, index + 1)) {
          pinned.add(name);
        } else {
          pinned.delete(name);
        }
      } else if (verb === "alter") {
        if (wordAt(tokens, index + 1) === "update" && wordAt(tokens, index + 2) === "to") {
          pinned.add(name);
        }
      } else if (verb === "drop") {
        // A comma-separated list of names.
        for (let offset = index; nameAt(tokens, offset) !== undefined; offset += 2) {
          pinned.delete(nameAt(tokens, offset)!);
          const next = tokens[offset + 1];
          if (next?.kind !== "symbol" || next.value !== ",") {
            break;
          }
        }
      }
    }
    return pinned;
  });

/**
 * `sql`, one statement that `split` produced, with the constant after each key word `PASSWORD`
 * replaced by `'***'`.
 */
/**
 * Whether the constant at `index` is a secret: after the key word `PASSWORD` or a quoted
 * `"password"` option, a `CONNECTION` string, or the value of `primary_conninfo`.
 */
const isSecretAt = (tokens: readonly Token[], index: number): boolean => {
  const previous = tokens[index - 1];
  if (wordAt(tokens, index - 1) === "password" || wordAt(tokens, index - 1) === "connection") {
    return true;
  }
  if (previous?.kind === "quoted" && previous.value.toLowerCase() === "password") {
    return true;
  }
  const assigned = isSymbol(previous, "=") || wordAt(tokens, index - 1) === "to";
  return assigned && wordAt(tokens, index - 2) === "primary_conninfo";
};

const maskPasswords = (sql: string): string => {
  const statements = Effect.runSync(Effect.result(split(sql)));
  // Unreachable for a statement of `split`; show nothing rather than a secret.
  if (Result.isFailure(statements)) {
    return "...";
  }
  const tokens = statements.success.flatMap((statement) => statement.tokens);
  let masked = "";
  let kept = 0;
  for (const [index, token] of tokens.entries()) {
    if (!isSecretAt(tokens, index)) {
      continue;
    }
    const unicode = wordAt(tokens, index) === "u" && isSymbol(tokens[index + 1], "&");
    const constant = unicode ? tokens[index + 2] : token;
    if (constant?.kind !== "string") {
      continue;
    }
    // SQL continues a constant across a newline, and an `E'…'` one keeps its backslash escapes.
    const escaped = sql[constant.start]?.toLowerCase() === "e";
    let end = constant.end;
    let next = skipPostgresTrivia(sql, end);
    while (sql[next] === "'") {
      end = quotedEnd(sql, next, "'", escaped) ?? sql.length;
      next = skipPostgresTrivia(sql, end);
    }
    masked += `${sql.slice(kept, token.start)}'***'`;
    kept = end;
  }
  return masked + sql.slice(kept);
};

/** One line of at most 80 characters of a statement, passwords masked, for error messages. */
export const excerpt = (sql: string): string => {
  const line = maskPasswords(sql).replace(/\s+/g, " ");
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
};

/** Refuses the history table and the reserved names, except the table of a drop guard at `guard`. */
const checkNames = (
  statement: Statement,
  guard?: number,
): Effect.Effect<void, PostgresExecutionError> => {
  for (const [index, token] of statement.tokens.entries()) {
    if (token.kind !== "word" && token.kind !== "quoted") {
      continue;
    }
    const name = token.value.toLowerCase();
    if (name === historyTable) {
      return Effect.fail(
        invalid(
          `statement ${statement.number} cannot access the applied-history table ${historyTable}: ${excerpt(statement.sql)}`,
        ),
      );
    }
    if (name.startsWith(reservedPrefix) && !name.startsWith(temporaryPrefix) && index !== guard) {
      return Effect.fail(
        invalid(
          `statement ${statement.number} uses the reserved identifier ${JSON.stringify(token.value)}: ${excerpt(statement.sql)}`,
        ),
      );
    }
  }
  return Effect.void;
};

const isHistorySchema = (token: Token | undefined) =>
  (token?.kind === "word" || token?.kind === "quoted") && token.value === historySchema;

/**
 * Whether the statement drops the history schema or renames it (ADR 0061 Decision 6.2): a
 * `DROP SCHEMA` naming it, or `ALTER SCHEMA <it> RENAME TO`. The tables of the driver live there.
 */
const touchesHistorySchema = (tokens: readonly Token[]): boolean => {
  const [first, second] = [0, 1].map((index) => wordAt(tokens, index));
  if (first === "drop" && second === "schema") {
    return tokens.slice(2).some(isHistorySchema);
  }
  return (
    first === "alter" &&
    second === "schema" &&
    isHistorySchema(tokens[2]) &&
    wordAt(tokens, 3) === "rename"
  );
};

/** The one reason of the four role switches, after the name of the form. */
const roleSwitch = (form: string): string =>
  `${form} changes the role of the later statements, and a migration runs as one role`;

/**
 * Why the statement `parsed` cannot run in the migration transaction, or `undefined`: the
 * subscription forms of ADR 0073 Decision 12.5 and the database, tablespace and server forms of
 * ADR 0074 Decisions 8.5 and 9.2, which PostgreSQL does not run in a transaction block, and the
 * role switches of ADR 0074 Decision 12.1, which would change the role of the later statements. The
 * options are read from the parsed statement.
 */
const transactionRefusal = (parsed: { readonly _tag: string }): string | undefined => {
  switch (parsed._tag) {
    case "SetRole":
      return roleSwitch("SET ROLE");
    case "ResetRole":
      return roleSwitch("RESET ROLE");
    case "SetSessionAuthorization":
      return roleSwitch("SET SESSION AUTHORIZATION");
    case "ResetSessionAuthorization":
      return roleSwitch("RESET SESSION AUTHORIZATION");
    case "CreateDatabase":
      return "CREATE DATABASE cannot run in a transaction block";
    case "DropDatabase":
      return "DROP DATABASE cannot run in a transaction block";
    case "AlterDatabaseTablespace":
      return "ALTER DATABASE ... SET TABLESPACE cannot run in a transaction block";
    case "CreateTablespace":
      return "CREATE TABLESPACE cannot run in a transaction block";
    case "DropTablespace":
      return "DROP TABLESPACE cannot run in a transaction block";
    case "AlterSystem":
      return "ALTER SYSTEM cannot run in a transaction block, and it changes the server for every database";
    case "CreateSubscription": {
      const { parameters } = parsed as CreateSubscription;
      return parameters?.connect === false || parameters?.createSlot === false
        ? undefined
        : "CREATE SUBSCRIPTION creates a replication slot: write connect = false or create_slot = false";
    }
    case "AlterSubscriptionRefresh":
      return "ALTER SUBSCRIPTION ... REFRESH PUBLICATION needs the publisher";
    case "AlterSubscriptionPublications":
      return (parsed as AlterSubscriptionPublications).refresh === false
        ? undefined
        : "ALTER SUBSCRIPTION ... SET | ADD | DROP PUBLICATION refreshes the publication: write refresh = false";
    case "AlterSubscriptionParameters": {
      const { parameters } = parsed as AlterSubscriptionParameters;
      return parameters.failover !== undefined
        ? "ALTER SUBSCRIPTION ... SET (failover) changes the slot"
        : parameters.twoPhase === false
          ? "ALTER SUBSCRIPTION ... SET (two_phase = false) changes the slot"
          : undefined;
    }
    case "DropSubscription":
      return "DROP SUBSCRIPTION may drop a replication slot, which PostgreSQL refuses in a transaction block";
    default:
      return undefined;
  }
};

/** The objects whose `CREATE`, `ALTER` or `DROP` has a form {@link transactionRefusal} refuses. */
const refusableObjects: ReadonlySet<string> = new Set(["database", "subscription", "tablespace"]);

/**
 * Refuses a form {@link transactionRefusal} names: one PostgreSQL does not run in a transaction
 * block, or a role switch.
 */
const checkTransactionForm = (
  statement: Statement,
): Effect.Effect<void, PostgresExecutionError> => {
  const [first, second] = [0, 1].map((index) => wordAt(statement.tokens, index));
  const refusable =
    first === "set" || first === "reset"
      ? true
      : first === "create" || first === "drop"
        ? refusableObjects.has(second ?? "")
        : first === "alter" && (second === "system" || refusableObjects.has(second ?? ""));
  if (!refusable) {
    return Effect.void;
  }
  // A statement that does not parse is left to the allowlist and to the parse that runs it.
  return Effect.flatMap(
    Effect.match(dialect.parse(`${statement.sql};`), {
      onFailure: () => undefined,
      onSuccess: (parsed) => parsed.map(transactionRefusal).find((reason) => reason !== undefined),
    }),
    (reason) =>
      reason === undefined
        ? Effect.void
        : Effect.fail(
            invalid(
              `statement ${statement.number} is not allowed in a migration: ${reason}: ${excerpt(statement.sql)}`,
            ),
          ),
  );
};

const checkStatement = (statement: Statement): Effect.Effect<void, PostgresExecutionError> => {
  const guard = guardIndex(statement.tokens);
  return Effect.andThen(
    checkNames(statement, guard),
    Effect.andThen(
      checkTransactionForm(statement),
      guard === undefined && (!allowed(statement.tokens) || touchesHistorySchema(statement.tokens))
        ? Effect.fail(
            invalid(
              `statement ${statement.number} is not allowed in a migration: ${excerpt(statement.sql)}`,
            ),
          )
        : Effect.void,
    ),
  );
};

const isExactly = (statement: Statement | undefined, keyword: string) =>
  statement?.tokens.length === 1 && wordAt(statement.tokens, 0) === keyword;

const checkStep = (statement: Statement): Effect.Effect<void, PostgresExecutionError> =>
  Effect.andThen(
    checkNames(statement),
    allowedStep(statement.tokens)
      ? Effect.void
      : Effect.fail(
          invalid(
            `statement ${statement.number} is not allowed after COMMIT: ${excerpt(statement.sql)}`,
          ),
        ),
  );

/** A statement after `COMMIT`, with the index it names. */
export interface ScriptStep extends ScriptStatement {
  readonly target: StepTarget;
}

/** A checked migration script. */
export interface Script {
  /** The statements between the `BEGIN` and `COMMIT` envelope, run in the driver's transaction. */
  readonly body: readonly ScriptStatement[];
  /** The number of the `COMMIT` statement that ends the envelope. */
  readonly commit: number;
  /** The statements after `COMMIT`, each run alone outside any transaction (ADR 0030). */
  readonly steps: readonly ScriptStep[];
}

const numbered = ({ number, sql }: Statement): ScriptStatement => ({ number, sql });

/**
 * Checks a migration script before anything executes (Decision 3, steps 1 to 4, and ADR 0030
 * Decision 4). The envelope, `BEGIN` and the first `COMMIT`, is recognized and never executed
 * because the driver owns the transaction.
 */
export const parseScript = (source: string): Effect.Effect<Script, PostgresExecutionError> =>
  Effect.gen(function* () {
    const statements = yield* split(source);
    if (!isExactly(statements[0], "begin")) {
      return yield* invalid("the script must start with exactly BEGIN");
    }
    const commit = statements.findIndex((statement) => isExactly(statement, "commit"));
    if (commit < 0) {
      return yield* invalid("the script must end with exactly COMMIT");
    }
    const body = statements.slice(1, commit);
    for (const statement of body) {
      yield* checkStatement(statement);
    }
    const steps = statements.slice(commit + 1);
    for (const step of steps) {
      yield* checkStep(step);
    }
    return {
      body: body.map(numbered),
      commit: commit + 1,
      steps: steps.map((step) => ({
        ...numbered(step),
        target: stepTarget(step),
      })),
    } satisfies Script;
  });

/**
 * Splits a script into its statements with a scanner built on `skipPostgresTrivia` (nested block
 * comments) that recognizes `'…'`, `E'…'`, `"…"` and dollar-quoted strings. An unterminated
 * token is an error.
 */
export const splitScript = (
  source: string,
): Effect.Effect<readonly ScriptStatement[], PostgresExecutionError> =>
  Effect.map(split(source), (statements) => statements.map(numbered));

/** The body of a script checked by {@link parseScript}. */
export const scriptBody = (
  source: string,
): Effect.Effect<readonly ScriptStatement[], PostgresExecutionError> =>
  Effect.map(parseScript(source), ({ body }) => body);
