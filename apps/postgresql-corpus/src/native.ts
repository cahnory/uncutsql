// Native PostgreSQL validity check of corpus entries (`report --native`). Each entry is loaded,
// statement by statement, into a fresh database created from template0. Role and extension
// scanning and the status mapping are pure; `validateEntry` needs a running server.
import { Effect } from "effect";
import pg from "pg";

import { compareCodePoints } from "@uncutsql/core/utils";
import type { Cluster } from "@uncutsql/postgresql/native-testing";

import { extractCheck, extractStage } from "./extract-stage.ts";
import type { ExtractOutcome, Loaded } from "./extract-stage.ts";
import type { EntryResult, LoadedEntry, NativeResult } from "./manifest.ts";
import type { SplitStatement } from "./split.ts";
import { splitStatements } from "./split.ts";

/** Lowercased bare words, decoded quoted identifiers, and punctuation; comments and strings dropped. */
interface Token {
  readonly quoted: boolean;
  readonly text: string;
}

const tokenPattern =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"((?:[^"]|"")*)"|([A-Za-z_\u0080-￿][A-Za-z0-9_$\u0080-￿]*)|(\S)/g;

const tokenize = (text: string): Token[] => {
  const tokens: Token[] = [];
  for (const match of text.matchAll(tokenPattern)) {
    if (match[1] !== undefined) {
      tokens.push({ quoted: true, text: match[1].replaceAll('""', '"') });
    } else if (match[2] !== undefined) {
      tokens.push({ quoted: false, text: match[2].toLowerCase() });
    } else if (match[3] !== undefined) {
      tokens.push({ quoted: false, text: match[3] });
    }
  }
  return tokens;
};

const isWord = (token: Token | undefined, word: string) =>
  token !== undefined && !token.quoted && token.text === word;

/** Role specifications that are not role names. */
const pseudoRoles = new Set(["current_role", "current_user", "public", "session_user"]);

/** Comma-separated role names from `from`, up to the first token that is not `name ,`. */
const roleList = (tokens: readonly Token[], from: number): string[] => {
  const roles: string[] = [];
  let index = from;
  while (index < tokens.length) {
    let token = tokens[index]!;
    if (isWord(token, "group") && tokens[index + 1] !== undefined) {
      token = tokens[++index]!;
    }
    if (!token.quoted && !/^[a-z_\u0080-￿]/.test(token.text)) {
      break;
    }
    if (token.quoted || !pseudoRoles.has(token.text)) {
      roles.push(token.text);
    }
    if (tokens[index + 1]?.text !== ",") {
      break;
    }
    index += 2;
  }
  return roles;
};

/** Roles of a `GRANT` or `REVOKE` whose first token is `tokens[0]`. */
const grantRoles = (tokens: readonly Token[]): string[] => {
  const target = isWord(tokens[0], "grant") ? "to" : "from";
  const at = tokens.findIndex((token) => isWord(token, target));
  if (at === -1) {
    return [];
  }
  const roles: string[] = [];
  if (!tokens.slice(0, at).some((token) => isWord(token, "on"))) {
    // Role membership: `GRANT a, b TO c` or `REVOKE [ADMIN OPTION FOR] a FROM c`.
    let start = 1;
    while (["admin", "inherit", "set", "option", "for"].some((w) => isWord(tokens[start], w))) {
      start++;
    }
    roles.push(...roleList(tokens, start));
  }
  roles.push(...roleList(tokens, at + 1));
  const by = tokens.findIndex(
    (token, index) => isWord(token, "granted") && isWord(tokens[index + 1], "by"),
  );
  if (by !== -1) {
    roles.push(...roleList(tokens, by + 2));
  }
  return roles;
};

/**
 * Roles named by `OWNER TO`, `GRANT … TO`, `REVOKE … FROM` (also inside `ALTER DEFAULT PRIVILEGES
 * [FOR ROLE …]`) and `GRANTED BY` in `statement`, and the granted roles of a role-membership
 * `GRANT`/`REVOKE` (no `ON`). `PUBLIC`, `CURRENT_USER`, `CURRENT_ROLE` and `SESSION_USER` are not
 * roles.
 */
export const statementRoles = (statement: string): string[] => {
  const tokens = tokenize(statement);
  const first = tokens[0];
  if (isWord(first, "grant") || isWord(first, "revoke")) {
    return grantRoles(tokens);
  }
  if (!isWord(first, "alter")) {
    return [];
  }
  if (isWord(tokens[1], "default") && isWord(tokens[2], "privileges")) {
    const roles: string[] = [];
    const grant = tokens.findIndex((token) => isWord(token, "grant") || isWord(token, "revoke"));
    tokens.slice(0, grant === -1 ? tokens.length : grant).forEach((token, index) => {
      if (
        isWord(token, "for") &&
        (isWord(tokens[index + 1], "role") || isWord(tokens[index + 1], "user"))
      ) {
        roles.push(...roleList(tokens, index + 2));
      }
    });
    return grant === -1 ? roles : [...roles, ...grantRoles(tokens.slice(grant))];
  }
  const roles: string[] = [];
  tokens.forEach((token, index) => {
    if (isWord(token, "owner") && isWord(tokens[index + 1], "to")) {
      roles.push(...roleList(tokens, index + 2));
    }
  });
  return roles;
};

/** The extension a `CREATE EXTENSION` statement loads, or undefined for any other statement. */
export const statementExtension = (statement: string): string | undefined => {
  const tokens = tokenize(statement);
  if (!isWord(tokens[0], "create") || !isWord(tokens[1], "extension")) {
    return undefined;
  }
  let index = 2;
  if (isWord(tokens[2], "if") && isWord(tokens[3], "not") && isWord(tokens[4], "exists")) {
    index = 5;
  }
  return tokens[index]?.text;
};

const unique = (items: readonly string[]) => [...new Set(items)].sort(compareCodePoints);

/** The SQL statements and the count of skipped psql meta-commands of an entry, in file order. */
export const entryStatements = (
  loaded: LoadedEntry,
): { readonly metaCommands: number; readonly statements: readonly SplitStatement[] } => {
  const all = loaded.files.flatMap((file) =>
    splitStatements(`${loaded.entry.id}/${file.path}`, file.text),
  );
  return {
    metaCommands: all.filter((statement) => statement.kind === "meta").length,
    statements: all.filter((statement) => statement.kind === "sql"),
  };
};

/** Roles to create (NOLOGIN) before loading the statements. */
export const collectRoles = (statements: readonly SplitStatement[]): string[] =>
  unique(statements.flatMap((statement) => statementRoles(statement.text)));

/** Extensions loaded by `CREATE EXTENSION`. */
export const collectExtensions = (statements: readonly SplitStatement[]): string[] =>
  unique(statements.flatMap((statement) => statementExtension(statement.text) ?? []));

/** What happened when an entry was loaded. */
type LoadOutcome =
  | { readonly kind: "loaded"; readonly metaCommands: number; readonly statements: number }
  | { readonly extensions: readonly string[]; readonly kind: "missing-extensions" }
  | { readonly kind: "failed"; readonly location: string; readonly message: string };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The manifest `native` value of a load outcome on the server `server` (its `server_version`). */
export const nativeResult = (outcome: LoadOutcome, server: string): NativeResult => {
  switch (outcome.kind) {
    case "loaded":
      return {
        detail:
          `${plural(outcome.statements, "statement")} executed` +
          (outcome.metaCommands === 0
            ? ""
            : `, ${plural(outcome.metaCommands, "psql meta-command")} skipped`),
        server,
        status: "valid",
      };
    case "missing-extensions":
      return {
        detail: `${outcome.extensions.length === 1 ? "extension" : "extensions"} ${outcome.extensions
          .map((name) => JSON.stringify(name))
          .join(", ")} not available on the server`,
        server,
        status: "unverified",
      };
    case "failed":
      return { detail: `${outcome.location}: ${outcome.message}`, server, status: "invalid" };
  }
};

const connect = async (config: pg.ClientConfig): Promise<pg.Client> => {
  const client = new pg.Client(config);
  await client.connect();
  return client;
};

const using = async <A>(config: pg.ClientConfig, body: (client: pg.Client) => Promise<A>) => {
  const client = await connect(config);
  try {
    return await body(client);
  } finally {
    await client.end();
  }
};

/** The `server_version` of the cluster, for example `18.7`. */
const serverVersion = (cluster: Cluster): Promise<string> =>
  using(
    cluster.connection(cluster.adminDatabase),
    async (client) =>
      (await client.query<{ server_version: string }>("SHOW server_version")).rows[0]!
        .server_version,
  );

let databases = 0;

/** Runs `body` with a fresh database created from template0 by `admin`, dropped afterward. */
const withFreshDatabase = async <A>(
  admin: pg.Client,
  body: (name: string) => Promise<A>,
): Promise<A> => {
  databases += 1;
  const name = `uncutsql_corpus_${process.pid}_${databases}`;
  const database = admin.escapeIdentifier(name);
  await admin.query(
    `CREATE DATABASE ${database} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LOCALE 'C'`,
  );
  try {
    return await body(name);
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  }
};

/**
 * Loads `loaded` into a fresh database of `cluster` and returns the outcome. Missing roles are
 * created NOLOGIN first and dropped afterward with the database; roles that already exist are left
 * untouched. Missing extensions stop the load before any statement runs. A loaded database is
 * passed to `extract` before it is dropped, while the roles still exist.
 */
const loadEntry = async (
  cluster: Cluster,
  loaded: LoadedEntry,
  extract?: (admin: pg.Client, database: string) => Promise<void>,
): Promise<LoadOutcome> => {
  const { metaCommands, statements } = entryStatements(loaded);
  const admin = cluster.connection(cluster.adminDatabase);
  return using(admin, async (client) => {
    const extensions = collectExtensions(statements);
    if (extensions.length > 0) {
      const available = new Set(
        (
          await client.query<{ name: string }>(
            "SELECT name FROM pg_available_extensions WHERE name = ANY($1)",
            [extensions],
          )
        ).rows.map((row) => row.name),
      );
      const missing = extensions.filter((name) => !available.has(name));
      if (missing.length > 0) {
        return { extensions: missing, kind: "missing-extensions" };
      }
    }
    const roles = collectRoles(statements);
    const existing = new Set(
      (
        await client.query<{ rolname: string }>(
          "SELECT rolname FROM pg_roles WHERE rolname = ANY($1)",
          [roles],
        )
      ).rows.map((row) => row.rolname),
    );
    const created = roles.filter((role) => !existing.has(role));
    for (const role of created) {
      await client.query(`CREATE ROLE ${client.escapeIdentifier(role)} NOLOGIN`);
    }
    try {
      return await withFreshDatabase(client, async (name) => {
        const outcome = await using(
          cluster.connection(name),
          async (target): Promise<LoadOutcome> => {
            // A server error ends the load; the connection stays usable for `end()`.
            for (const statement of statements) {
              try {
                await target.query(statement.text);
              } catch (cause) {
                return {
                  kind: "failed",
                  location: `${statement.file}:${statement.line}:${statement.column}`,
                  message: cause instanceof Error ? cause.message : String(cause),
                };
              }
            }
            return { kind: "loaded", metaCommands, statements: statements.length };
          },
        );
        if (outcome.kind === "loaded") {
          await extract?.(client, name);
        }
        return outcome;
      });
    } finally {
      for (const role of created) {
        await client.query(`DROP ROLE IF EXISTS ${client.escapeIdentifier(role)}`);
      }
    }
  });
};

/** The extract stage on the database `name`, where `loaded` was just loaded. */
const extractLoaded = (
  cluster: Cluster,
  admin: pg.Client,
  name: string,
  loaded: LoadedEntry,
): Promise<ExtractOutcome> => {
  const open = <A>(database: string, body: (database: Loaded) => Promise<A>) =>
    using(cluster.connection(database), (client) =>
      body({ client, target: cluster.url(database) }),
    );
  return open(name, (source) =>
    Effect.runPromise(
      extractStage(source, loaded.entry.managedSchemas, (body) =>
        withFreshDatabase(admin, (replay) => open(replay, body)),
      ),
    ),
  );
};

/**
 * Loads every entry, extracts those that load, and returns their manifest `native` and
 * `extract` values, keyed by entry id.
 */
export const validateEntries = async (
  cluster: Cluster,
  entries: readonly LoadedEntry[],
  progress: (id: string, result: EntryResult) => void = () => {},
): Promise<Map<string, EntryResult>> => {
  const server = await serverVersion(cluster);
  const results = new Map<string, EntryResult>();
  for (const loaded of entries) {
    let extracted: ExtractOutcome | undefined;
    const outcome = await loadEntry(cluster, loaded, async (admin, name) => {
      extracted = await extractLoaded(cluster, admin, name, loaded);
    });
    const result: EntryResult = {
      native: nativeResult(outcome, server),
      ...(extracted === undefined ? {} : { extract: extractCheck(extracted, server) }),
    };
    results.set(loaded.entry.id, result);
    progress(loaded.entry.id, result);
  }
  return results;
};
