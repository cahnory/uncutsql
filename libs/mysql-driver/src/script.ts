// The script protocol of ADR 0010 Decision 3: split, allowlist (with Decision 4's guard forms) and
// reserved names. This targets trusted, checksummed, generated migrations; it is not a sandbox for
// arbitrary SQL.
import { Effect, Result } from "effect";

import { temporaryName } from "@uncutsql/core";
import { copyTrivia, mysqlTrivia, triviaSkipper } from "@uncutsql/mysql/tokens";
import type { MysqlTrivia } from "@uncutsql/mysql/tokens";

import { defaultDatabase } from "./catalog.ts";
import { MysqlExecutionError } from "./error.ts";
import type { StatementTargets } from "./progress.ts";

type Token =
  /** An unquoted key word or identifier, folded to lower case. */
  | { readonly end: number; readonly kind: "word"; readonly start: number; readonly value: string }
  /** A backtick-quoted identifier, unescaped. */
  | {
      readonly end: number;
      readonly kind: "quoted";
      readonly start: number;
      readonly value: string;
    }
  /** A single-quoted string. */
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

/** A guard of the script protocol, as the SQL text of its table and constraint names. */
export interface ScriptGuard {
  /** The constraint name as written, for `ALTER TABLE <table> DROP CHECK <constraint>`. */
  readonly constraint: string;
  /**
   * `drop` for the exact forms of Decision 4; `type_change` for any other predicate, a type-change
   * guard of ADR 0065 Decision 6.3.
   */
  readonly kind: "drop" | "type_change";
  /** The table name as written, possibly qualified. */
  readonly table: string;
}

/** The table a data statement writes, as the server reads its names. */
export interface ScriptWrite {
  /** Absent for a table of the connection's database. */
  readonly database?: string;
  readonly table: string;
}

/** One statement of a migration script, numbered from 1 over the whole script. */
export interface ScriptStatement {
  /** Present when the statement is a guard (Decision 4, or a type-change guard). */
  readonly guard?: ScriptGuard;
  readonly number: number;
  readonly sql: string;
  /**
   * Present for `INSERT`, `UPDATE` and `DELETE`, which do not commit implicitly: they run in a
   * transaction group (ADR 0065 Decision 4).
   */
  readonly write?: ScriptWrite;
}

/** A script that fails the protocol: "Invalid migration script: <reason>". */
const invalid = (reason: string) =>
  new MysqlExecutionError({ message: `Invalid migration script: ${reason}` });

const word = /[A-Za-z_$\u0080-￿][A-Za-z0-9_$\u0080-￿]*/y;
const number = /[0-9][A-Za-z0-9_$.\u0080-￿]*/y;

const match = (pattern: RegExp, source: string, offset: number): string | undefined => {
  pattern.lastIndex = offset;
  return pattern.exec(source)?.[0];
};

/**
 * The offset after the quoted token opened at `start`, or undefined when it is unterminated. A
 * doubled quote is an escaped quote, and in a string a backslash escapes the next character.
 */
const quotedEnd = (source: string, start: number, quote: string): number | undefined => {
  let offset = start + 1;
  while (offset < source.length) {
    const char = source[offset];
    if (quote === "'" && char === "\\") {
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
  Result.fail(
    invalid(
      `unterminated ${quote === "`" ? "quoted identifier" : "string literal"} at offset ${start}`,
    ),
  );

/** The comment rules of one script protocol, compiled once. */
interface Scanner {
  readonly rejected: MysqlTrivia["rejected"];
  readonly skip: (source: string, offset: number) => number;
}

const scannerOf = (trivia: MysqlTrivia): Scanner => ({
  rejected: copyTrivia(trivia).rejected,
  skip: triviaSkipper(trivia),
});

/** Splits a script into statements at the semicolons outside comments, strings and identifiers. */
const split = (
  source: string,
  scanner: Scanner,
): Result.Result<readonly Statement[], MysqlExecutionError> => {
  const statements: Statement[] = [];
  let tokens: Token[] = [];
  const flush = () => {
    if (tokens.length > 0) {
      statements.push({
        number: statements.length + 1,
        sql: source.slice(tokens[0]!.start, tokens.at(-1)!.end),
        tokens,
      });
    }
    tokens = [];
  };
  let offset = 0;
  while ((offset = scanner.skip(source, offset)) < source.length) {
    const start = offset;
    const char = source[start]!;
    const rejection = scanner.rejected.find(({ prefix }) => source.startsWith(prefix, start));
    if (rejection !== undefined) {
      return Result.fail(invalid(`${rejection.message} (offset ${start})`));
    }
    if (source.startsWith("/*", start)) {
      return Result.fail(invalid(`unterminated block comment at offset ${start}`));
    }
    if (char === ";") {
      flush();
      offset++;
      continue;
    }
    if (char === '"') {
      return Result.fail(
        invalid(
          `double quotes are not supported at offset ${start}: use '…' for strings and \`…\` for identifiers`,
        ),
      );
    }
    const name = match(word, source, start);
    if (name !== undefined) {
      offset = start + name.length;
      tokens.push({ end: offset, kind: "word", start, value: name.toLowerCase() });
    } else if (char === "'") {
      const end = quotedEnd(source, start, "'");
      if (end === undefined) {
        return unterminated("'", start);
      }
      offset = end;
      tokens.push({ end: offset, kind: "string", start });
    } else if (char === "`") {
      const end = quotedEnd(source, start, "`");
      if (end === undefined) {
        return unterminated("`", start);
      }
      offset = end;
      tokens.push({
        end: offset,
        kind: "quoted",
        start,
        value: source.slice(start + 1, offset - 1).replaceAll("``", "`"),
      });
    } else {
      const digits = match(number, source, start);
      offset = start + (digits?.length ?? 1);
      tokens.push({ end: offset, kind: "symbol", start, value: source.slice(start, offset) });
    }
  }
  flush();
  return Result.succeed(statements);
};

const reservedTables = new Set(["__uncutsql_migrations", "__uncutsql_progress"]);
const reservedPrefix = "__uncutsql_";
/** The names that expand, fill and contract give what contract drops (ADR 0047 Decision 3). */
const temporaryPrefix = temporaryName("");
const guardName = /^__uncutsql_guard_[1-9][0-9]*$/;

const wordAt = (tokens: readonly Token[], index: number): string | undefined => {
  const token = tokens[index];
  return token?.kind === "word" ? token.value : undefined;
};

const symbolAt = (tokens: readonly Token[], index: number): string | undefined => {
  const token = tokens[index];
  return token?.kind === "symbol" ? token.value : undefined;
};

const isName = (token: Token | undefined): token is Extract<Token, { kind: "quoted" | "word" }> =>
  token?.kind === "word" || token?.kind === "quoted";

/** Whether an identifier, folded to lower case, is one that only uncutsql may use. */
const isReserved = (name: string): boolean =>
  name.startsWith(reservedPrefix) && !name.startsWith(temporaryPrefix);

/** Whether the name at `index` is a table or column name: not reserved, or temporary. */
const isPlainName = (tokens: readonly Token[], index: number): boolean => {
  const token = tokens[index];
  return isName(token) && !isReserved(token.value.toLowerCase());
};

/**
 * The guard when the statement is one guard `ALTER TABLE [db.]t ADD CONSTRAINT __uncutsql_guard_<n>
 * CHECK (…)` alone, and the index of its constraint name, with optionally backtick-quoted names.
 * The predicate is a `drop` guard when it is one of Decision 4's forms, `FALSE` or `column IS
 * NULL`. Any other predicate is a `type_change` guard, recognized only with `typeChanges`.
 */
const guardOf = (
  statement: Statement,
  typeChanges: boolean,
): { readonly guard: ScriptGuard; readonly index: number } | undefined => {
  const { sql, tokens } = statement;
  if (wordAt(tokens, 0) !== "alter" || wordAt(tokens, 1) !== "table" || !isPlainName(tokens, 2)) {
    return undefined;
  }
  let next = 3;
  if (symbolAt(tokens, 3) === "." && isPlainName(tokens, 4)) {
    next = 5;
  }
  const constraint = tokens[next + 2];
  if (
    wordAt(tokens, next) !== "add" ||
    wordAt(tokens, next + 1) !== "constraint" ||
    !isName(constraint) ||
    !guardName.test(constraint.value.toLowerCase()) ||
    wordAt(tokens, next + 3) !== "check" ||
    symbolAt(tokens, next + 4) !== "("
  ) {
    return undefined;
  }
  const open = next + 4;
  if (groupEnd(tokens, open) !== tokens.length) {
    return undefined;
  }
  // The tokens after the opening parenthesis, the closing one included.
  const rest = tokens.slice(open + 1);
  const tableCheck = rest.length === 2 && wordAt(rest, 0) === "false";
  const columnCheck =
    rest.length === 4 &&
    isPlainName(rest, 0) &&
    wordAt(rest, 1) === "is" &&
    wordAt(rest, 2) === "null";
  const kind = tableCheck || columnCheck ? "drop" : typeChanges ? "type_change" : undefined;
  if (kind === undefined) {
    return undefined;
  }
  const base = statement.tokens[0]!.start;
  const slice = (token: Token) => sql.slice(token.start - base, token.end - base);
  return {
    guard: {
      constraint: slice(constraint),
      kind,
      table: sql.slice(tokens[2]!.start - base, tokens[next - 1]!.end - base),
    },
    index: next + 2,
  };
};

/**
 * The indices of the guard names that an `ALTER TABLE` drops with `DROP CHECK` at depth 0, as in
 * `ALTER TABLE t DROP CHECK __uncutsql_guard_1, MODIFY c SMALLINT` (ADR 0065 Decision 6.3).
 */
const droppedGuardsOf = (tokens: readonly Token[]): readonly number[] => {
  if (wordAt(tokens, 0) !== "alter" || wordAt(tokens, 1) !== "table") {
    return [];
  }
  const indexes: number[] = [];
  let depth = 0;
  tokens.forEach((token, index) => {
    if (token.kind === "symbol") {
      depth += token.value === "(" ? 1 : token.value === ")" ? -1 : 0;
    } else if (
      depth === 0 &&
      token.kind === "word" &&
      token.value === "drop" &&
      wordAt(tokens, index + 1) === "check"
    ) {
      const name = tokens[index + 2];
      if (isName(name) && guardName.test(name.value.toLowerCase())) {
        indexes.push(index + 2);
      }
    }
  });
  return indexes;
};

/** Words that make `CREATE TABLE` copy another table or a query when they appear at depth 0. */
const copyingWords = new Set(["like", "select", "table", "values", "with"]);

/** Whether `CREATE TABLE` (at `tokens[0..1]`) copies another table or a query. */
const copiesTable = (tokens: readonly Token[]): boolean => {
  let depth = 0;
  for (let index = 2; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.kind === "symbol") {
      if (token.value === "(") {
        depth++;
        // `CREATE TABLE t (LIKE u)` and `CREATE TABLE t (SELECT …)`.
        const inner = wordAt(tokens, index + 1);
        if (depth === 1 && (inner === "like" || inner === "select")) {
          return true;
        }
      } else if (token.value === ")") {
        depth--;
      }
    } else if (token.kind === "word") {
      if (token.value === "select" || (depth === 0 && copyingWords.has(token.value))) {
        return true;
      }
    }
  }
  return false;
};

/** Whether the leading key words are allowed (Decision 3, step 2). */
const allowed = (tokens: readonly Token[]): boolean => {
  const [first, second] = [0, 1].map((index) => wordAt(tokens, index));
  switch (first) {
    case "create":
      return (
        second === "database" ||
        second === "view" ||
        (second === "table" && !copiesTable(tokens)) ||
        // `CREATE SQL SECURITY {DEFINER | INVOKER} VIEW` (ADR 0021 Decision 4).
        (second === "sql" &&
          wordAt(tokens, 2) === "security" &&
          ["definer", "invoker"].includes(wordAt(tokens, 3) ?? "") &&
          wordAt(tokens, 4) === "view")
      );
    case "alter":
      return second === "database" || second === "table";
    case "drop":
      return second === "database" || second === "table" || second === "view";
    case "rename":
      return second === "table";
    default:
      return false;
  }
};

/** `[database.]table` at `index`, and the index after it. */
const tableAt = (
  { sql, tokens }: Statement,
  index: number,
): { readonly next: number; readonly write: ScriptWrite } | undefined => {
  const base = tokens[0]!.start;
  const text = (token: Extract<Token, { kind: "quoted" | "word" }>) =>
    token.kind === "quoted" ? token.value : sql.slice(token.start - base, token.end - base);
  const first = tokens[index];
  if (!isName(first)) {
    return undefined;
  }
  const second = tokens[index + 2];
  return symbolAt(tokens, index + 1) === "." && isName(second)
    ? { next: index + 3, write: { database: text(first), table: text(second) } }
    : { next: index + 1, write: { table: text(first) } };
};

/** The index after the parenthesized group that opens at `index`. */
const groupEnd = (tokens: readonly Token[], index: number): number | undefined => {
  if (symbolAt(tokens, index) !== "(") {
    return undefined;
  }
  let depth = 0;
  for (let next = index; next < tokens.length; next++) {
    const symbol = symbolAt(tokens, next);
    depth += symbol === "(" ? 1 : symbol === ")" ? -1 : 0;
    if (depth === 0) {
      return next + 1;
    }
  }
  return undefined;
};

/**
 * The clauses of `UPDATE` and `DELETE` that are not allowed (none of them is inside parentheses).
 * Both words are reserved, so unquoted they are a column name only after a dot. `returning` is
 * absent: it is a valid column name, and the server refuses the clause itself.
 */
const refusedClauses = new Set(["limit", "order"]);

/** Whether a refused clause word appears at depth 0 from `index`, not as a qualified name. */
const hasRefusedClause = (tokens: readonly Token[], index: number): boolean => {
  let depth = 0;
  return tokens.slice(index).some((token, offset) => {
    if (token.kind === "symbol") {
      depth += token.value === "(" ? 1 : token.value === ")" ? -1 : 0;
    }
    return (
      depth === 0 &&
      token.kind === "word" &&
      refusedClauses.has(token.value) &&
      symbolAt(tokens, index + offset - 1) !== "."
    );
  });
};

/** Whether the tokens from `index` are `[(column, …)] VALUES (…)[, (…)]…` and nothing else. */
const insertsRows = (tokens: readonly Token[], index: number): boolean => {
  let next = index;
  if (symbolAt(tokens, next) === "(") {
    // A column list, not a parenthesized query.
    if (["select", "table", "values", "with"].includes(wordAt(tokens, next + 1) ?? "")) {
      return false;
    }
    next = groupEnd(tokens, next) ?? tokens.length;
  }
  if (wordAt(tokens, next) !== "values") {
    return false;
  }
  let end = groupEnd(tokens, next + 1);
  while (end !== undefined && symbolAt(tokens, end) === ",") {
    end = groupEnd(tokens, end + 1);
  }
  return end === tokens.length;
};

/**
 * The written table of the single-table `INSERT INTO … VALUES`, `UPDATE … SET` and `DELETE FROM`
 * forms (ADR 0065 Decision 3.1), with no modifier or other clause.
 */
const writeOf = (statement: Statement): ScriptWrite | undefined => {
  const { tokens } = statement;
  switch (wordAt(tokens, 0)) {
    case "insert": {
      const target = wordAt(tokens, 1) === "into" ? tableAt(statement, 2) : undefined;
      return target !== undefined && insertsRows(tokens, target.next) ? target.write : undefined;
    }
    case "update": {
      const target = tableAt(statement, 1);
      if (target === undefined) {
        return undefined;
      }
      const set = wordAt(tokens, target.next) === "as" ? target.next + 2 : target.next;
      return wordAt(tokens, set) === "set" && !hasRefusedClause(tokens, set + 1)
        ? target.write
        : undefined;
    }
    case "delete": {
      const target = wordAt(tokens, 1) === "from" ? tableAt(statement, 2) : undefined;
      if (target === undefined) {
        return undefined;
      }
      return target.next === tokens.length ||
        (wordAt(tokens, target.next) === "where" && !hasRefusedClause(tokens, target.next + 1))
        ? target.write
        : undefined;
    }
    default:
      return undefined;
  }
};

/** Whether the statement is `TRUNCATE [TABLE] [database.]table`. */
const truncates = (statement: Statement): boolean => {
  const { tokens } = statement;
  return (
    wordAt(tokens, 0) === "truncate" &&
    tableAt(statement, wordAt(tokens, 1) === "table" ? 2 : 1)?.next === tokens.length
  );
};

/** One line of at most 80 characters of a statement, for error messages. */
export const excerpt = (sql: string): string => {
  const line = sql.replace(/\s+/g, " ");
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
};

const checkStatement = (
  statement: Statement,
  dataStatements: boolean,
): Effect.Effect<ScriptStatement, MysqlExecutionError> => {
  const { tokens } = statement;
  const recognized = guardOf(statement, dataStatements);
  // The guard names that a type change drops are reserved too, except in that one position.
  const dropped = dataStatements ? droppedGuardsOf(tokens) : [];
  for (const [index, token] of tokens.entries()) {
    if (!isName(token)) {
      continue;
    }
    const name = token.value.toLowerCase();
    if (reservedTables.has(name)) {
      return Effect.fail(
        invalid(
          `statement ${statement.number} cannot access the uncutsql table ${name}: ${excerpt(statement.sql)}`,
        ),
      );
    }
    // Temporary names go with the data statements that fill what replaces them (ADR 0065
    // Decision 4.7).
    if (
      (dataStatements ? isReserved(name) : name.startsWith(reservedPrefix)) &&
      index !== recognized?.index &&
      !dropped.includes(index)
    ) {
      return Effect.fail(
        invalid(
          `statement ${statement.number} uses the reserved identifier ${JSON.stringify(token.value)}: ${excerpt(statement.sql)}`,
        ),
      );
    }
  }
  const write = dataStatements ? writeOf(statement) : undefined;
  if (
    recognized === undefined &&
    write === undefined &&
    !allowed(tokens) &&
    !(dataStatements && truncates(statement))
  ) {
    return Effect.fail(
      invalid(
        `statement ${statement.number} is not allowed in a migration: ${excerpt(statement.sql)}`,
      ),
    );
  }
  return Effect.succeed({
    ...(recognized === undefined ? {} : { guard: recognized.guard }),
    number: statement.number,
    sql: statement.sql,
    ...(write === undefined ? {} : { write }),
  });
};

/**
 * The objects one checked statement names (Decision 3, "Resumption", case 2): the table of a
 * `CREATE` or `ALTER TABLE` (and its `RENAME TO` target), both sides of `RENAME TABLE`, the tables
 * of `DROP TABLE`, the view of `CREATE`/`DROP VIEW`, or the database of a database statement.
 * Relations are `<database>.<name>`, with `database` (the connection's) written `<default>`.
 */
const targetsOf = (scanner: Scanner, sql: string, database: string): StatementTargets => {
  // A checked statement splits again; anything else names nothing.
  const statements = split(sql, scanner);
  const tokens = (Result.isSuccess(statements) ? statements.success[0]?.tokens : undefined) ?? [];
  const relations: string[] = [];
  const databases: string[] = [];
  const text = (token: Extract<Token, { kind: "quoted" | "word" }>) =>
    token.kind === "quoted" ? token.value : sql.slice(token.start, token.end);
  const relative = (name: string) => (name === database ? defaultDatabase : name);
  /** Reads `[db.]name` at `index`, returns the index after it. */
  const relation = (index: number): number | undefined => {
    const first = tokens[index];
    if (!isName(first)) {
      return undefined;
    }
    const second = tokens[index + 2];
    if (symbolAt(tokens, index + 1) === "." && isName(second)) {
      relations.push(`${relative(text(first))}.${text(second)}`);
      return index + 3;
    }
    relations.push(`${defaultDatabase}.${text(first)}`);
    return index + 1;
  };
  /** Skips `IF [NOT] EXISTS` at `index`. */
  const skipIf = (index: number): number => {
    if (wordAt(tokens, index) !== "if") {
      return index;
    }
    return wordAt(tokens, index + 1) === "not" ? index + 3 : index + 2;
  };
  /** Reads `name [TO name] {, …}` from `index`. */
  const list = (index: number, pairs: boolean) => {
    let next: number | undefined = index;
    while (next !== undefined) {
      next = relation(next);
      if (next !== undefined && pairs && wordAt(tokens, next) === "to") {
        next = relation(next + 1);
      }
      next = next !== undefined && symbolAt(tokens, next) === "," ? next + 1 : undefined;
    }
  };
  const [first, second] = [wordAt(tokens, 0), wordAt(tokens, 1)];
  if (second === "database") {
    const name = tokens[skipIf(2)];
    databases.push(isName(name) ? relative(text(name)) : defaultDatabase);
  } else if (first === "rename") {
    list(2, true);
  } else if (first === "drop") {
    list(skipIf(2), false);
  } else if (first === "create") {
    relation(skipIf(2));
  } else if (first === "alter") {
    relation(2);
    let depth = 0;
    tokens.forEach((token, index) => {
      if (token.kind === "symbol") {
        depth += token.value === "(" ? 1 : token.value === ")" ? -1 : 0;
      } else if (depth === 0 && token.kind === "word" && token.value === "rename") {
        const at = ["to", "as"].includes(wordAt(tokens, index + 1) ?? "") ? index + 2 : index + 1;
        if (!["column", "index", "key"].includes(wordAt(tokens, at) ?? "")) {
          relation(at);
        }
      }
    });
  }
  return { databases, relations: [...new Set(relations)] };
};

/** The script protocol under one grammar's comment rules. */
export interface ScriptProtocol {
  readonly checkScript: (
    source: string,
  ) => Effect.Effect<readonly ScriptStatement[], MysqlExecutionError>;
  readonly splitScript: (
    source: string,
  ) => Effect.Effect<readonly ScriptStatement[], MysqlExecutionError>;
  readonly statementTargets: (sql: string, database: string) => StatementTargets;
}

/**
 * The script protocol of a trivia record (the grammar's): `#`, `-- ` and non-nesting block
 * comments are skipped, and each rejected opening fails with its message and offset. The data
 * statements are allowed only with `dataStatements`.
 */
export const scriptProtocol = (trivia: MysqlTrivia, dataStatements: boolean): ScriptProtocol => {
  const scanner = scannerOf(trivia);
  return {
    checkScript: (source) =>
      Effect.flatMap(
        Effect.suspend(() => Effect.fromResult(split(source, scanner))),
        (statements) =>
          Effect.forEach(statements, (statement) => checkStatement(statement, dataStatements)),
      ),
    splitScript: (source) =>
      Effect.suspend(() =>
        Effect.fromResult(
          Result.map(split(source, scanner), (statements) =>
            statements.map(({ number, sql }) => ({ number, sql })),
          ),
        ),
      ),
    statementTargets: (sql, database) => targetsOf(scanner, sql, database),
  };
};

const mysqlProtocol = scriptProtocol(mysqlTrivia, true);

/**
 * Splits a script into its statements with a scanner built on MySQL's trivia (`#`, `-- ` and
 * non-nesting block comments) that recognizes `'…'` with backslash escapes and `''`, and `` `…` ``
 * with doubled backticks. `"`, an unterminated token, `/*!` and `/*+` are errors.
 */
export const splitScript: (
  source: string,
) => Effect.Effect<readonly ScriptStatement[], MysqlExecutionError> = mysqlProtocol.splitScript;

/**
 * Checks a migration script before anything executes (Decision 3, steps 1 to 3) and returns its
 * statements, with the recognized drop guards of Decision 4.
 */
export const checkScript: (
  source: string,
) => Effect.Effect<readonly ScriptStatement[], MysqlExecutionError> = mysqlProtocol.checkScript;

/**
 * The objects one checked statement names (Decision 3, "Resumption", case 2), under MySQL's
 * trivia.
 */
export const statementTargets: (sql: string, database: string) => StatementTargets =
  mysqlProtocol.statementTargets;
