// The apply-time availability check of managed extensions (ADR 0026 Decision 7): whether the
// server and the current role can bring each of them to the state the lock declares.
import { Effect } from "effect";

import type { DatabaseExtension, DatabaseSchema } from "@uncutsql/core";
import { fixedExtensionSchema } from "@uncutsql/postgresql";

import type { PostgresSession } from "./connection.ts";
import { PostgresExecutionError } from "./error.ts";
import { catalogQuery, literal } from "./inspect.ts";

interface InstalledExtension {
  readonly schema: string;
  readonly version: string;
}

interface AvailableVersion {
  readonly isDefault: boolean;
  readonly trusted: boolean;
  readonly version: string;
}

/** The extensions of a model in name order. */
export const byName = (extensions: readonly DatabaseExtension[] = []) =>
  extensions.toSorted((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );

/** The `pg_extension` row of `name`, if the extension is installed. */
export const installedExtension = (session: PostgresSession, name: string) =>
  Effect.map(
    catalogQuery(
      session,
      "installed extension",
      `SELECT n.nspname AS schema, e.extversion AS version FROM pg_extension e
        JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = ${literal(name)}`,
    ),
    ([row]) => row as InstalledExtension | undefined,
  );

const availableVersions = (session: PostgresSession, name: string) =>
  Effect.map(
    catalogQuery(
      session,
      "available extension versions",
      `SELECT v.version, v.trusted, v.version IS NOT DISTINCT FROM e.default_version AS "isDefault"
        FROM pg_available_extension_versions v JOIN pg_available_extensions e ON e.name = v.name
        WHERE v.name = ${literal(name)}`,
    ),
    (rows) => rows as unknown as readonly AvailableVersion[],
  );

const hasUpdatePath = (session: PostgresSession, name: string, source: string, target: string) =>
  Effect.map(
    catalogQuery(
      session,
      "extension update paths",
      `SELECT FROM pg_extension_update_paths(${literal(name)})
        WHERE source = ${literal(source)} AND target = ${literal(target)} AND path IS NOT NULL`,
    ),
    (rows) => rows.length > 0,
  );

/** Why the current role cannot create the extension, if it cannot. */
const privilegeProblem = (session: PostgresSession, name: string, trusted: boolean) =>
  Effect.map(
    catalogQuery(
      session,
      "extension privileges",
      `SELECT current_user AS role, current_database() AS database,
        current_setting('is_superuser') = 'on' AS superuser,
        has_database_privilege(current_database(), 'CREATE') AS "canCreate"`,
    ),
    ([row]) => {
      if (!trusted) {
        return row?.["superuser"] === true
          ? []
          : [
              `${name} needs a superuser: it is not trusted and role ${String(row?.["role"])} is not a superuser`,
            ];
      }
      return row?.["canCreate"] === true
        ? []
        : [
            `${name} needs CREATE on database ${String(row?.["database"])}: role ${String(row?.["role"])} does not have it`,
          ];
    },
  );

const checkExtension = (session: PostgresSession, { name, schema, version }: DatabaseExtension) =>
  Effect.gen(function* () {
    const installed = yield* installedExtension(session, name);
    if (installed !== undefined) {
      const problems: string[] = [];
      // An extension with a fixed schema (`plpgsql`, the procedural languages) has none declared.
      const declared = schema ?? fixedExtensionSchema(name);
      if (installed.schema !== declared) {
        problems.push(`${name} is installed in schema ${installed.schema}, declared ${declared}`);
      }
      if (version !== undefined && installed.version !== version) {
        // `pg_extension_update_paths` fails for an extension whose files are gone.
        const reachable =
          (yield* availableVersions(session, name)).length > 0 &&
          (yield* hasUpdatePath(session, name, installed.version, version));
        if (!reachable) {
          problems.push(
            `${name} cannot be updated from ${installed.version} to ${version} (no update path)`,
          );
        }
      }
      return problems;
    }
    const available = yield* availableVersions(session, name);
    if (!available.length) {
      return [`${name} is not available (pg_available_extensions has no ${name})`];
    }
    const created = available.find((item) =>
      version === undefined ? item.isDefault : item.version === version,
    );
    if (created === undefined && version !== undefined) {
      const versions = available
        .map((item) => item.version)
        .toSorted((left, right) => left.localeCompare(right, "en", { numeric: true }));
      return [`${name} version ${version} is not available (available: ${versions.join(", ")})`];
    }
    // Without a default version, PostgreSQL itself refuses the unpinned statement.
    return created === undefined ? [] : yield* privilegeProblem(session, name, created.trusted);
  });

/**
 * Fails with every reason why the managed extensions of `model` cannot be created or updated on
 * this server, in name order. Must run in a transaction set up by `setUpTransaction`.
 */
export const checkExtensions = (
  session: PostgresSession,
  model: DatabaseSchema,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    const problems = (yield* Effect.forEach(byName(model.extensions), (extension) =>
      checkExtension(session, extension),
    )).flat();
    if (problems.length) {
      return yield* Effect.fail(
        new PostgresExecutionError({
          message: `Extensions are not available on the server: ${problems.join("; ")}`,
        }),
      );
    }
  });
