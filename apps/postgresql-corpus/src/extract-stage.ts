// The extract stage of native mode (ADR 0031 Decision 9): extract a loaded database with the
// driver, then check the round trip, the formatting fixed point, completeness and the replay of
// the first migration. The status mapping and completeness are pure; the rest needs a server.
import { isDeepStrictEqual } from "node:util";

import { Data, Effect } from "effect";
import type pg from "pg";

import {
  diffDatabases,
  formatExtractOmissions,
  hashMigrationPair,
  planDatabaseMigration,
} from "@uncutsql/core";
import type { DatabaseSchema, ExtractOmission, ExtractResult } from "@uncutsql/core";
import {
  canonicalDatabaseSchema,
  dialect,
  encodeMigration,
  lowerMigration,
} from "@uncutsql/postgresql";
import {
  catalogFingerprint,
  executor,
  inspectDatabase,
  setUpTransaction,
} from "@uncutsql/postgresql-driver";
import type { Scope } from "@uncutsql/postgresql-driver";

import type { ExtractCheck } from "./manifest.ts";

type ExtractStep = "completeness" | "extract" | "fixed point" | "replay" | "round trip";

/** What happened when a loaded database was extracted. */
export type ExtractOutcome =
  | { readonly kind: "round-trips" }
  | { readonly kind: "omissions"; readonly omitted: readonly ExtractOmission[] }
  | { readonly difference: string; readonly kind: "fails"; readonly step: ExtractStep };

const maxDifference = 400;

const shorten = (text: string) => {
  const line = text.replaceAll(/\s*\n\s*/g, " ").trim();
  return line.length > maxDifference ? `${line.slice(0, maxDifference)}…` : line;
};

/**
 * The manifest `extract` value of an outcome on the server `server`. The detail of `omissions` is
 * the count per category, then `: ` and the first three lines.
 */
export const extractCheck = (outcome: ExtractOutcome, server: string): ExtractCheck => {
  switch (outcome.kind) {
    case "round-trips":
      return { server, status: "round-trips" };
    case "omissions": {
      const counts = (["unsupported", "unmanaged", "dependent"] as const).flatMap((category) => {
        const count = outcome.omitted.filter((item) => item.category === category).length;
        return count === 0 ? [] : [`${count} ${category}`];
      });
      const lines = formatExtractOmissions(outcome.omitted).slice(0, 3).map(shorten);
      return { detail: `${counts.join(", ")}: ${lines.join("; ")}`, server, status: "omissions" };
    }
    case "fails":
      return { detail: `${outcome.step}: ${shorten(outcome.difference)}`, server, status: "fails" };
  }
};

const show = (value: unknown) => (value === undefined ? "absent" : JSON.stringify(value));

/** The path and both values of the first difference of two plain values, or undefined. */
export const firstDifference = (
  expected: unknown,
  actual: unknown,
  path = "",
): string | undefined => {
  if (isDeepStrictEqual(expected, actual)) {
    return undefined;
  }
  if (
    typeof expected === "object" &&
    typeof actual === "object" &&
    expected !== null &&
    actual !== null &&
    Array.isArray(expected) === Array.isArray(actual)
  ) {
    const left = expected as Record<string, unknown>;
    const right = actual as Record<string, unknown>;
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const found = firstDifference(
        left[key],
        right[key],
        Array.isArray(expected) ? `${path}[${key}]` : path === "" ? key : `${path}.${key}`,
      );
      if (found !== undefined) {
        return found;
      }
    }
  }
  return `${path === "" ? "value" : path}: expected ${show(expected)}, got ${show(actual)}`;
};

/** An object of the managed scope, read from the catalog. Names are `schema.object[.sub]`. */
export interface CatalogObject {
  readonly kind:
    | "constraint"
    | "function"
    | "index"
    | "policy"
    | "relation"
    | "rule"
    | "trigger"
    | "type";
  readonly name: string;
  /** The table, view or domain that owns the object. */
  readonly owner: string | null;
  readonly schema: string;
}

/**
 * The objects of `objects` that are neither in `model` nor named by an omission, directly or
 * through their unit: an owner that is not in the model and that an omission names, or names a
 * part of. Overloads of a function are counted.
 */
export const unaccounted = (
  objects: readonly CatalogObject[],
  model: DatabaseSchema,
  omitted: readonly ExtractOmission[],
): readonly string[] => {
  const key = (schema: string | undefined, name: string) => `${schema}.${name}`;
  const tables = new Map(
    model.tables.map((table) => [key(table.identity.schema, table.name), table]),
  );
  const relations = new Set([
    ...tables.keys(),
    ...[...(model.views ?? []), ...(model.sequences ?? [])].map((item) =>
      key(item.identity.schema, item.name),
    ),
  ]);
  const types = new Set(
    [...(model.enums ?? []), ...(model.domains ?? []), ...(model.types ?? [])].map((item) =>
      key(item.identity.schema, item.name),
    ),
  );
  const domainChecks = new Map(
    (model.domains ?? []).map((item) => [
      key(item.identity.schema, item.name),
      (Array.isArray(item.definition["postgresql:checks"])
        ? (item.definition["postgresql:checks"] as readonly { readonly name?: unknown }[])
        : []
      ).map((check) => check.name),
    ]),
  );
  const triggers = new Set(
    (model.triggers ?? []).map((item) =>
      key(item.target.schema, `${item.target.name}.${item.name}`),
    ),
  );
  const names = omitted.map((item) => item.name);
  const named = (name: string) => names.includes(name);
  const unitOmitted = (unit: string) =>
    !relations.has(unit) && names.some((name) => name === unit || name.startsWith(`${unit}.`));
  const functionCount = (items: readonly string[], name: string) =>
    items.filter((item) => item === name).length;
  const modelFunctions = (model.functions ?? []).map((item) =>
    key(item.identity.schema, item.name),
  );
  const catalogFunctions = objects
    .filter((object) => object.kind === "function")
    .map((object) => key(object.schema, object.name));

  const covered = (object: CatalogObject): boolean => {
    const owner = object.owner === null ? undefined : key(object.schema, object.owner);
    const own = key(object.schema, object.name);
    const sub = owner === undefined ? own : `${owner}.${object.name}`;
    if (object.kind === "function") {
      return (
        functionCount(catalogFunctions, own) <=
        functionCount(modelFunctions, own) + functionCount(names, own)
      );
    }
    if (owner !== undefined && unitOmitted(owner)) {
      return true;
    }
    switch (object.kind) {
      case "relation":
        return relations.has(own) || named(own) || unitOmitted(own);
      case "type":
        return types.has(own) || named(own);
      case "constraint":
        return (
          (tables
            .get(owner!)
            ?.constraints.some((item) => item.properties["name"] === object.name) ??
            false) ||
          (domainChecks.get(owner!)?.includes(object.name) ?? false) ||
          named(sub)
        );
      case "index":
        return (
          (tables.get(owner!)?.indexes?.some((item) => item.name === object.name) ?? false) ||
          named(own) ||
          named(sub)
        );
      case "trigger":
        return triggers.has(sub) || named(sub);
      case "policy":
      case "rule":
        return named(sub);
    }
  };

  return objects
    .filter((object) => !covered(object))
    .map(
      (object) =>
        `${object.kind} ${object.schema}.${object.owner === null || object.kind === "relation" ? "" : `${object.owner}.`}${object.name}`,
    );
};

const notMember = (catalog: string, oid: string) => `NOT EXISTS (SELECT 1 FROM pg_depend m
  WHERE m.classid = '${catalog}'::regclass AND m.objid = ${oid} AND m.deptype = 'e')`;

/**
 * Every relation, function, type, constraint, index, trigger, policy and rule of the namespaces
 * `$1`, without extension members, identity sequences and the indexes of constraints (they are
 * their table and constraint) and what PostgreSQL creates for a type.
 */
const catalogQuery = `
  WITH rel AS (
    SELECT c.oid, c.relkind, n.nspname AS schema, c.relname AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ANY($1) AND ${notMember("pg_class", "c.oid")}
  )
  SELECT 'relation' AS kind, r.schema, r.name,
    (SELECT t.relname FROM pg_depend d JOIN pg_class t ON t.oid = d.refobjid
      WHERE r.relkind = 'S' AND d.classid = 'pg_class'::regclass AND d.objid = r.oid
        AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a' LIMIT 1) AS owner
  FROM rel r
  WHERE r.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE r.relkind = 'S'
      AND d.classid = 'pg_class'::regclass AND d.objid = r.oid AND d.deptype = 'i')
  UNION ALL
  SELECT 'function', n.nspname, p.proname, NULL
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = ANY($1) AND ${notMember("pg_proc", "p.oid")}
    AND NOT EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'i')
  UNION ALL
  SELECT 'type', n.nspname, t.typname, NULL
  FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
  LEFT JOIN pg_class c ON c.oid = t.typrelid
  WHERE n.nspname = ANY($1) AND ${notMember("pg_type", "t.oid")}
    AND t.typtype <> 'm' AND (t.typrelid = 0 OR c.relkind = 'c')
    AND NOT EXISTS (SELECT 1 FROM pg_type e WHERE e.oid = t.typelem AND e.typarray = t.oid)
  UNION ALL
  SELECT 'constraint', n.nspname, k.conname, COALESCE(r.name, y.typname)
  FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
  LEFT JOIN rel r ON r.oid = k.conrelid
  LEFT JOIN pg_type y ON y.oid = k.contypid AND ${notMember("pg_type", "y.oid")}
  WHERE n.nspname = ANY($1) AND k.contype IN ('p', 'u', 'f', 'c', 'x')
    AND (r.oid IS NOT NULL OR y.oid IS NOT NULL)
  UNION ALL
  SELECT 'index', r.schema, r.name, t.name
  FROM rel r JOIN pg_index x ON x.indexrelid = r.oid JOIN rel t ON t.oid = x.indrelid
  WHERE NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = r.oid
    AND k.conrelid = x.indrelid AND k.contype IN ('p', 'u', 'x'))
  UNION ALL
  SELECT 'trigger', r.schema, g.tgname, r.name
  FROM pg_trigger g JOIN rel r ON r.oid = g.tgrelid WHERE NOT g.tgisinternal
  UNION ALL
  SELECT 'policy', r.schema, p.polname, r.name FROM pg_policy p JOIN rel r ON r.oid = p.polrelid
  UNION ALL
  SELECT 'rule', r.schema, w.rulename, r.name
  FROM pg_rewrite w JOIN rel r ON r.oid = w.ev_class WHERE w.rulename <> '_RETURN'
  ORDER BY 1, 2, 4, 3`;

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** Runs `body` in a read-only transaction under the session settings of migrations. */
const reading = async <A>(client: pg.Client, body: () => Promise<A>): Promise<A> => {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
  try {
    await run(setUpTransaction(client));
    return await body();
  } finally {
    await client.query("ROLLBACK");
  }
};

const modelOf = (sql: string) =>
  run(Effect.flatMap(dialect.parse(sql), (statements) => dialect.toDatabaseSchema(statements)));

/** Generates the first migration from the schema `sql`, as `generate` does, and applies it. */
const applyFirstMigration = async (target: string, sql: string) => {
  const desired = await modelOf(sql);
  const empty = dialect.emptyDatabaseSchema!;
  const migration = planDatabaseMigration(await run(diffDatabases(empty, desired)));
  const script = await run(
    Effect.flatMap(lowerMigration(migration, empty, desired), encodeMigration),
  );
  const reason = "The corpus only checks forward replay.";
  const text = `-- uncutsql-down unavailable: ${reason}\n`;
  await run(
    executor.apply(
      target,
      [{ down: { reason, text }, id: 1, sha256: hashMigrationPair(script, text), sql: script }],
      desired,
      (actual, expected, stage) =>
        Effect.flatMap(diffDatabases(expected, actual), (diff) =>
          diff.changes.length
            ? Effect.fail(
                new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
              )
            : Effect.void,
        ),
    ),
  );
};

/** A loaded database: its connection string and an open client on it. */
export interface Loaded {
  readonly client: pg.Client;
  readonly target: string;
}

/** A check of the extract stage that failed, with its first difference. */
class StepFailure extends Data.TaggedError("StepFailure")<{
  readonly difference: string;
  readonly step: ExtractStep;
}> {}

/** The managed scope could not be read from the source database. */
class ScopeError extends Data.TaggedError("ScopeError")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** Runs `body` as the step `name`: a rejection fails the step with its message. */
const step = <A>(name: ExtractStep, body: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new StepFailure({ difference: messageOf(cause), step: name }),
    try: body,
  });

/** Runs `body` as the step `name`, which fails with the difference `body` returns. */
const check = (name: ExtractStep, body: () => Promise<string | undefined>) =>
  Effect.flatMap(step(name, body), (difference) =>
    difference === undefined
      ? Effect.void
      : Effect.fail(new StepFailure({ difference, step: name })),
  );

/** `extract` has no model: it reads the namespaces of `scope` and every database-wide object. */
const everything = (scope: readonly string[]): Scope => ({ namespaces: scope, objects: "every" });

/** The managed scope of an entry without `managedSchemas`: every user namespace. */
const userSchemas = async (client: pg.Client): Promise<string[]> =>
  (
    await client.query<{ name: string }>(
      `SELECT nspname AS name FROM pg_namespace
      WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema' ORDER BY 1`,
    )
  ).rows.map((row) => row.name);

/**
 * Extracts the database `source` and checks it (ADR 0031 Decision 9). `withReplay` runs its body
 * on a second fresh database. `extract` is replaceable for tests.
 */
export const extractStage = (
  source: Loaded,
  managedSchemas: readonly string[] | undefined,
  withReplay: (body: (replay: Loaded) => Promise<void>) => Promise<void>,
  extract: NonNullable<typeof executor.extract> = executor.extract!,
): Effect.Effect<ExtractOutcome, ScopeError> =>
  Effect.gen(function* () {
    const scope =
      managedSchemas ??
      (yield* Effect.tryPromise({
        catch: (cause) => new ScopeError({ cause, message: messageOf(cause) }),
        try: () => userSchemas(source.client),
      }));
    const result: ExtractResult = yield* step("extract", () =>
      run(extract(source.target, { managedSchemas: scope })),
    );
    const sql = result.parts.map((part) => part.sql).join("\n");
    const model = yield* step("round trip", async () =>
      run(canonicalDatabaseSchema(await modelOf(sql))),
    );
    if (result.omitted.length === 0) {
      yield* check("round trip", async () => {
        const live = await reading(source.client, () =>
          run(inspectDatabase(source.client, everything(scope))),
        );
        return firstDifference(live, model);
      });
    }
    yield* check("fixed point", async () => {
      for (const part of result.parts) {
        const formatted = await run(
          Effect.flatMap(dialect.parse(part.sql), (statements) => dialect.format!(statements)),
        );
        const difference = firstDifference(
          part.sql.split("\n"),
          formatted.split("\n"),
          `${part.name} line `,
        );
        if (difference !== undefined) {
          return difference;
        }
      }
      return undefined;
    });
    yield* check("completeness", async () => {
      const objects = await reading(
        source.client,
        async () => (await source.client.query<CatalogObject>(catalogQuery, [scope])).rows,
      );
      const missing = unaccounted(objects, model, result.omitted);
      return missing.length === 0
        ? undefined
        : `${missing.length} neither extracted nor omitted: ${missing.slice(0, 3).join("; ")}`;
    });
    if (result.omitted.length > 0) {
      return { kind: "omissions", omitted: result.omitted } as const;
    }
    yield* check("replay", async () => {
      let difference: string | undefined;
      await withReplay(async (replay) => {
        await applyFirstMigration(replay.target, sql);
        const fingerprint = (client: pg.Client) =>
          reading(client, () => run(catalogFingerprint(client, everything(scope))));
        difference = firstDifference(
          await fingerprint(source.client),
          await fingerprint(replay.client),
        );
      });
      return difference;
    });
    return { kind: "round-trips" } as const;
  }).pipe(
    Effect.catchTag("StepFailure", ({ difference, step }) =>
      Effect.succeed<ExtractOutcome>({ difference, kind: "fails", step }),
    ),
  );
