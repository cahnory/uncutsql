// The script protocol of ADR 0004 Decision 3: split, envelope, classifiers and reserved names. This
// targets trusted, checksummed, generated migrations; it is not a sandbox for arbitrary SQL.
import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";
import { dialect, maintenanceReach } from "@uncutsql/postgresql";
import type { Statement as ParsedStatement } from "@uncutsql/postgresql";
import { skipPostgresTrivia } from "@uncutsql/postgresql/tokens";

import { bodyRefusal } from "./body.ts";
import { PostgresExecutionError } from "./error.ts";
import { historySchema, quoteIdent } from "./inspect.ts";
import type { ObjectName, StepTarget } from "./progress.ts";
import { stepOutcome } from "./step.ts";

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

const isSymbol = (token: Token | undefined, value: string) =>
  token?.kind === "symbol" && token.value === value;

/** Whether `transactionalStep` reads the model: only for what `CLUSTER` or `REINDEX` reaches. */
export const stepNeedsModel = ({ target }: ScriptStep): boolean =>
  (target.kind === "cluster" && target.statement.index !== undefined) ||
  (target.kind === "reindex" && target.statement.tablespace !== undefined);

/** A detach step as it runs inside a transaction: without its last word, `CONCURRENTLY`. */
const plainDetach = (sql: string): Effect.Effect<string, PostgresExecutionError> =>
  Effect.map(split(sql), ([statement]) => sql.slice(0, statement!.tokens.at(-1)!.start).trimEnd());

/** A step of a concurrent index as it runs inside a transaction: without its `CONCURRENTLY`. */
const withoutConcurrently = (sql: string): Effect.Effect<string, PostgresExecutionError> =>
  Effect.map(split(sql), ([statement]) => {
    const { tokens } = statement!;
    const concurrently = tokens[wordAt(tokens, 1) === "unique" ? 3 : 2]!;
    return sql.slice(0, concurrently.start) + sql.slice(concurrently.end);
  });

const qualifiedName = ({ name, schema }: ObjectName) => `${quoteIdent(schema)}.${quoteIdent(name)}`;

/**
 * The statements that leave the catalog a step leaves and run inside a transaction (ADR 0032
 * Decision 2, planner decision Y8). `model` is the state the step runs on, needed where
 * {@link stepNeedsModel} says so; `check` is the partition constraint that a detach leaves as a
 * `CHECK`, absent when it leaves none.
 */
export const transactionalStep = (
  step: ScriptStep,
  model?: DatabaseSchema,
  check?: string,
): Effect.Effect<readonly string[], PostgresExecutionError> => {
  const { sql, target } = step;
  switch (target.kind) {
    case "comment":
      return Effect.succeed([sql]);
    case "create":
    case "drop":
      return Effect.map(withoutConcurrently(sql), (rewritten) => [rewritten]);
    case "vacuum":
      return Effect.succeed([]);
    case "detach":
      return Effect.map(plainDetach(sql), (rewritten) => [
        rewritten,
        ...(check === undefined
          ? []
          : [`ALTER TABLE ${qualifiedName(target.partition)} ADD CHECK (${check})`]),
      ]);
    case "cluster":
      return Effect.succeed(
        stepNeedsModel(step)
          ? maintenanceReach(model!, target.statement).clustered.map(
              (relation) =>
                `ALTER TABLE ${qualifiedName(relation)} CLUSTER ON ${quoteIdent(relation.index)}`,
            )
          : [],
      );
    case "reindex":
      return Effect.succeed(
        stepNeedsModel(step)
          ? maintenanceReach(model!, target.statement).reindexed.map(
              (index) =>
                `ALTER INDEX ${qualifiedName(index)} SET TABLESPACE ${quoteIdent(target.statement.tablespace!)}`,
            )
          : [],
      );
  }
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

/** A statement the body may not run, with why. */
const refused = (statement: Statement, reason: string) =>
  Effect.fail(
    invalid(
      `statement ${statement.number} is not allowed in a migration: ${reason}: ${excerpt(statement.sql)}`,
    ),
  );

// The parser's message is not printed: it may quote a password.
const unreadable = "the PostgreSQL dialect cannot read it";

/** The AST of the statement, or `undefined` when the dialect cannot read it as one statement. */
const parsedStatement = (statement: Statement): Effect.Effect<ParsedStatement | undefined> =>
  Effect.match(dialect.parse(`${statement.sql};`), {
    onFailure: () => undefined,
    onSuccess: ([parsed, ...rest]) => (rest.length > 0 ? undefined : parsed),
  });

const checkStatement = (statement: Statement): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    const guard = guardIndex(statement.tokens);
    yield* checkNames(statement, guard);
    const parsed = yield* parsedStatement(statement);
    const reason = parsed === undefined ? unreadable : bodyRefusal(parsed);
    if (reason !== undefined) {
      return yield* refused(statement, reason);
    }
    if (guard === undefined && touchesHistorySchema(statement.tokens)) {
      return yield* refused(
        statement,
        `the driver keeps its tables in the schema ${historySchema}`,
      );
    }
  });

const isExactly = (statement: Statement | undefined, keyword: string) =>
  statement?.tokens.length === 1 && wordAt(statement.tokens, 0) === keyword;

const checkStep = (statement: Statement): Effect.Effect<ScriptStep, PostgresExecutionError> =>
  Effect.gen(function* () {
    yield* checkNames(statement);
    const parsed = yield* parsedStatement(statement);
    const outcome = parsed === undefined ? { reason: unreadable } : stepOutcome(parsed);
    if ("target" in outcome) {
      return { ...numbered(statement), target: outcome.target };
    }
    const reason = outcome.reason === undefined ? "" : `${outcome.reason}: `;
    return yield* invalid(
      `statement ${statement.number} is not allowed after COMMIT: ${reason}${excerpt(statement.sql)}`,
    );
  });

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
    const steps = yield* Effect.forEach(statements.slice(commit + 1), checkStep);
    return {
      body: body.map(numbered),
      commit: commit + 1,
      steps,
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
