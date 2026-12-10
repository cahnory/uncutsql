// The libSQL script runner (ADR 0017 Decision 5). `prepare` reads only the first statement of its
// text and libSQL exposes no `sourceSQL` (L11), so the script is split with the `splitScript` of
// `@uncutsql/sqlite-driver`. The envelope and pragmas are checked by statement keywords, with the
// rules and messages of `libs/sqlite-driver/src/script.ts`, then each body statement runs alone.
import { Effect } from "effect";

import { lowercaseAscii } from "@uncutsql/core/utils";
import { splitScript, SqliteExecutionError } from "@uncutsql/sqlite-driver";
import type { ScriptStatement, ScriptToken, SqliteConnection } from "@uncutsql/sqlite-driver";

/** Run a call into `libsql`, failing with its message. */
export const library = <A>(operation: () => A): Effect.Effect<A, SqliteExecutionError> =>
  Effect.try({
    catch: (cause) =>
      new SqliteExecutionError({ message: cause instanceof Error ? cause.message : String(cause) }),
    try: operation,
  });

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
