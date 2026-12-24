// Baseline rendering, data reads and the restore comparison of `compact` (ADR 0033 Decisions 1 to
// 3). The reads run on the caller's session.
import { isDeepStrictEqual } from "node:util";

import { Effect } from "effect";

import {
  describeChange,
  diffDatabases,
  formatExtractOmissions,
  planDatabaseMigration,
  SchemaDiffError,
} from "@uncutsql/core";
import type {
  DatabaseExternals,
  DatabaseSchema,
  EnvironmentChange,
  ExtractedPart,
  ExtractOmission,
  MigrationSource,
} from "@uncutsql/core";
import { dialect, encodeMigration, lowerMigration } from "@uncutsql/postgresql";

import type { CatalogFingerprint } from "./catalog.ts";
import type { PostgresSession } from "./connection.ts";
import { describeDifferences } from "./differences.ts";
import { describeCause, PostgresExecutionError } from "./error.ts";
import { extractSchema } from "./extract.ts";
import {
  catalogQuery,
  identityOwned,
  literal,
  managedNamespace,
  notExtensionRelation,
  notHistory,
} from "./inspect.ts";
import { pinnedExtensions, splitScript } from "./script.ts";
import type { Script } from "./script.ts";

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

const qualified = (schema: string, name: string) => `${quoteIdent(schema)}.${quoteIdent(name)}`;

const writeFailure = (cause: { readonly message: string }) =>
  new PostgresExecutionError({ message: `Cannot write the baseline: ${describeCause(cause)}` });

/** The model `generate` reads from extracted parts. */
export const partsModel = (parts: readonly ExtractedPart[]) =>
  dialect.parse(parts.map(({ sql }) => sql).join("\n")).pipe(
    Effect.flatMap((statements) => dialect.toDatabaseSchema(statements)),
    Effect.mapError(writeFailure),
  );

/**
 * The script of the first migration of `desired`, as `generate` writes it, with the `rows`
 * statements between its tables and its foreign keys.
 */
export const firstMigration = (desired: DatabaseSchema, rows: readonly string[] = []) => {
  const empty = dialect.emptyDatabaseSchema!;
  return diffDatabases(empty, desired).pipe(
    Effect.flatMap((diff) => lowerMigration(planDatabaseMigration(diff), empty, desired)),
    Effect.flatMap((plan) => encodeMigration(plan, rows)),
    Effect.mapError(writeFailure),
  );
};

const changeVerbs = { alter: "alters", create: "creates", drop: "drops" } as const;

/**
 * ADR 0074 Decision 11.5: refuses a prefix with environment statements, which a baseline cannot
 * carry, before any database is opened. It names each change with the first migration that makes
 * it.
 */
export const checkClusterStatements = (
  migrations: readonly Pick<MigrationSource, "id" | "sql">[],
  externals: DatabaseExternals | undefined,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    const head = `Cannot compact migrations 1 to ${migrations.at(-1)!.id}`;
    const documents = yield* Effect.forEach(migrations, ({ id, sql }) =>
      dialect.parse(sql).pipe(
        Effect.mapError(
          (error) =>
            new PostgresExecutionError({
              message: `${head}: migration ${id}: ${error.message}`,
              migrationId: id,
            }),
        ),
      ),
    );
    /** The environment changes of the first `count` migrations. */
    const changesOf = (count: number) =>
      dialect
        .toDatabaseSchema(
          dialect.combineSchemas!(documents.slice(0, count)),
          "after",
          externals === undefined ? {} : { externals },
        )
        .pipe(
          Effect.map((model): readonly EnvironmentChange[] => model.environment?.changes ?? []),
          Effect.mapError((error) => {
            const lines =
              error instanceof SchemaDiffError
                ? error.diagnostics.map(
                    ({ document, message, statement }) =>
                      `migration ${migrations[document ?? 0]!.id}: ${statement === undefined ? "" : `statement ${statement + 1}: `}${message}`,
                  )
                : [error.message];
            return new PostgresExecutionError({
              message: [`${head}:`, ...lines, "Nothing was written."].join("\n  "),
            });
          }),
        );
    // One replay, unless the prefix is refused.
    if (!(yield* changesOf(migrations.length)).length) {
      return;
    }
    const lines = new Map<string, string>();
    let seen = 0;
    for (const [index, { id }] of migrations.entries()) {
      const changes = yield* changesOf(index + 1);
      for (const { action, kind, name } of changes.slice(seen)) {
        const key = JSON.stringify([action, kind, name]);
        if (!lines.has(key)) {
          lines.set(key, `  migration ${id} ${changeVerbs[action]} ${kind} ${name}`);
        }
      }
      seen = changes.length;
    }
    return yield* Effect.fail(
      new PostgresExecutionError({
        message: [
          `${head}: they change roles, databases, tablespaces or server settings, and a baseline holds the schema only:`,
          ...lines.values(),
        ].join("\n"),
      }),
    );
  });

/** The tables whose rows a baseline holds and a restore compares, as a `FROM` and `WHERE`. */
const managedRelations = (scope: readonly string[], kinds: string) =>
  `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN (${kinds}) AND ${managedNamespace("n", scope)}
    AND ${notHistory("n", "c")} AND ${notExtensionRelation("c")}`;

// Read back under `standard_conforming_strings = on`, as migrations run.
const rowLiteral = (value: unknown, type: string) =>
  value === null ? "NULL" : `'${String(value).replaceAll("'", "''")}'::${type}`;

/**
 * The `INSERT` statements of the rows of one table (ADR 0033 Decision 2): its columns that take a
 * value, each value as its text output cast to the column's type, in the order of the row text.
 */
const tableInserts = (session: PostgresSession, schema: string, name: string) =>
  Effect.gen(function* () {
    const table = qualified(schema, name);
    const columns = yield* catalogQuery(
      session,
      `columns of ${schema}.${name}`,
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
        a.attidentity = 'a' AS always
      FROM pg_attribute a
      WHERE a.attrelid = ${literal(table)}::regclass AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attgenerated = ''
      ORDER BY a.attnum`,
    );
    // `format` writes the type's output, which a cast to text does not for every type.
    const values = columns.map((column, index) => {
      const value = `__uncutsql_row.${quoteIdent(String(column["name"]))}`;
      return `CASE WHEN num_nulls(${value}) = 0 THEN format('%s', ${value}) END AS "${index}"`;
    });
    const rows = yield* catalogQuery(
      session,
      `rows of ${schema}.${name}`,
      `SELECT ${values.join(", ")} FROM ONLY ${table} AS __uncutsql_row
      ORDER BY __uncutsql_row::text COLLATE "C"`,
    );
    if (!rows.length) {
      return [];
    }
    if (!columns.length) {
      return rows.map(() => `INSERT INTO ${table} DEFAULT VALUES`);
    }
    const names = columns.map((column) => quoteIdent(String(column["name"]))).join(", ");
    const overriding = columns.some((column) => column["always"] === true)
      ? " OVERRIDING SYSTEM VALUE"
      : "";
    const tuples = rows.map((row) => {
      const tuple = columns.map((column, index) => rowLiteral(row[index], String(column["type"])));
      return `(${tuple.join(", ")})`;
    });
    return [`INSERT INTO ${table} (${names})${overriding} VALUES\n${tuples.join(",\n")}`];
  });

/**
 * The statements that load the rows of every managed table, in table name order. Each must parse
 * in the dialect, like any statement of a migration.
 */
const rowStatements = (session: PostgresSession, scope: readonly string[]) =>
  Effect.gen(function* () {
    // A partitioned table holds no row, so no row is read through both a parent and a partition.
    const tables = yield* catalogQuery(
      session,
      "tables with rows",
      `SELECT n.nspname AS schema, c.relname AS name ${managedRelations(scope, "'r'")}
      ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`,
    );
    const statements = (yield* Effect.forEach(tables, (row) =>
      tableInserts(session, String(row["schema"]), String(row["name"])),
    )).flat();
    yield* Effect.forEach(statements, (statement) =>
      dialect.parse(`${statement};`).pipe(Effect.mapError(writeFailure)),
    );
    return statements;
  });

interface Sequence {
  /** The column of an identity sequence. */
  readonly column: string | null;
  readonly cycle: boolean;
  readonly increment: string;
  readonly max: string;
  readonly min: string;
  readonly name: string;
  readonly schema: string;
  readonly start: string;
  /** The table of an identity column, in the sequence's schema. */
  readonly table: string | null;
}

interface Position extends Sequence {
  /** What `nextval` returns next; meaningless when `pastBound`. */
  readonly next: string;
  /** `nextval` was called and one more increment leaves the bounds. */
  readonly pastBound: boolean;
}

/** The position of a sequence from its `last_value` and `is_called`, in bigint arithmetic. */
const positionOf = (sequence: Sequence, lastValue: string, isCalled: boolean): Position => {
  const next = BigInt(lastValue) + (isCalled ? BigInt(sequence.increment) : BigInt(0));
  return {
    ...sequence,
    next: String(next),
    pastBound: next > BigInt(sequence.max) || next < BigInt(sequence.min),
  };
};

/** The next value of every managed sequence: standalone, serial-owned and identity. */
const readPositions = (session: PostgresSession, scope: readonly string[]) =>
  Effect.gen(function* () {
    const sequences = (yield* catalogQuery(
      session,
      "sequence positions",
      `SELECT n.nspname AS schema, c.relname AS name, s.seqstart::text AS start,
        s.seqincrement::text AS increment, s.seqmin::text AS min, s.seqmax::text AS max,
        s.seqcycle AS cycle, o."table", o."column"
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_sequence s ON s.seqrelid = c.oid
      LEFT JOIN LATERAL (
        SELECT t.relname AS "table", a.attname AS "column"
        FROM pg_depend dep
        JOIN pg_class t ON t.oid = dep.refobjid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = dep.refobjsubid
        WHERE ${identityOwned("c")} AND dep.classid = 'pg_class'::regclass AND dep.objid = c.oid
          AND dep.refclassid = 'pg_class'::regclass AND dep.deptype = 'i'
        LIMIT 1
      ) o ON true
      WHERE c.relkind = 'S' AND ${managedNamespace("n", scope)} AND ${notHistory("n", "c")}
        AND ${notExtensionRelation("c")}
      ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"`,
    )) as unknown as readonly Sequence[];
    return yield* Effect.forEach(sequences, (sequence) =>
      Effect.map(
        catalogQuery(
          session,
          "sequence position",
          `SELECT last_value::text AS "lastValue", is_called AS "isCalled"
          FROM ${qualified(sequence.schema, sequence.name)}`,
        ),
        ([row]) => positionOf(sequence, String(row!["lastValue"]), row!["isCalled"] === true),
      ),
    );
  });

/** `RESTART` for each sequence whose next value is not the start the baseline creates it with. */
const restartStatements = (positions: readonly Position[]): readonly string[] =>
  positions
    .filter(({ next, start }) => next !== start)
    .map(({ column, name, next, schema, table }) =>
      table === null || column === null
        ? `ALTER SEQUENCE ${qualified(schema, name)} RESTART WITH ${next}`
        : `ALTER TABLE ${qualified(schema, table)} ALTER COLUMN ${quoteIdent(column)} RESTART WITH ${next}`,
    );

/** Removes the version of every managed extension that is not in `pinned`. */
const unpin = (model: DatabaseSchema, pinned: ReadonlySet<string>): DatabaseSchema =>
  model.extensions === undefined
    ? model
    : {
        ...model,
        extensions: model.extensions.map((extension) => {
          if (pinned.has(extension.name)) {
            return extension;
          }
          const { version: _, ...unversioned } = extension;
          return unversioned;
        }),
      };

/** `script` with `statements` as the last statements before its final `COMMIT`. */
const beforeCommit = (script: string, statements: readonly string[]) =>
  Effect.map(splitScript(script), (parts) => {
    // The encoder writes no step here, since extract writes no `CONCURRENTLY`.
    const offset = script.lastIndexOf(parts.at(-1)!.sql);
    const added = statements.map((statement) => `${statement};\n`).join("");
    return script.slice(0, offset) + added + script.slice(offset);
  });

/** A migration of the replayed prefix with its checked script. */
export interface PrefixScript {
  readonly migration: Pick<MigrationSource, "id">;
  readonly script: Script;
}

/**
 * ADR 0033 Decisions 1 and 2: the baseline of the schema and rows that `scripts` left in `scope`,
 * read on `session`. Must run in a transaction with the settings of migration transactions, and
 * with the output settings of the `compact` replay for the values to be exact; it leaves
 * `search_path` changed. It fails, before writing any text, for objects extract omits and for
 * sequences that have no next value to restart with, or only by cycling.
 */
export const renderBaseline = (
  session: PostgresSession,
  scope: readonly string[],
  scripts: readonly PrefixScript[],
): Effect.Effect<string, PostgresExecutionError> =>
  Effect.gen(function* () {
    const { omitted, parts } = yield* extractSchema(session, { managedSchemas: scope });
    const positions = yield* readPositions(session, scope);
    const unwritable: readonly ExtractOmission[] = [
      ...omitted,
      ...positions
        .filter(({ pastBound }) => pastBound)
        .map(({ cycle, name, schema }) => ({
          category: "unsupported" as const,
          detail: cycle ? "cycling sequence at its bound" : "sequence exhausted",
          kind: "sequence position",
          name: `${schema}.${name}`,
        })),
    ];
    if (unwritable.length) {
      return yield* Effect.fail(
        new PostgresExecutionError({
          message: [
            `Cannot compact migrations 1 to ${scripts.at(-1)!.migration.id}: the replayed schema holds objects a baseline cannot write:`,
            ...formatExtractOmissions(unwritable),
          ].join("\n"),
        }),
      );
    }
    const pinned = yield* pinnedExtensions(scripts.map(({ script }) => script));
    // Extract leaves `search_path = public`, under which the baseline reads the literals.
    const rows = yield* rowStatements(session, scope);
    const encoded = yield* firstMigration(unpin(yield* partsModel(parts), pinned), rows);
    const script = yield* beforeCommit(encoded, restartStatements(positions));
    return `${script}\n`;
  });

interface TableData {
  /** The digest of the rows' text forms in `C` order; null for an empty table. */
  readonly digest: string | null;
  readonly name: string;
  readonly rows: string;
}

interface SequenceData {
  /** `schema.table.column` for an identity sequence, whose own name follows the table's history. */
  readonly name: string;
  readonly next: string;
}

interface MaterializedViewData {
  readonly name: string;
  readonly populated: boolean;
}

/** What a restore compares beyond the schema (ADR 0033 Decision 2), each list ordered by name. */
export interface BaselineData {
  readonly materializedViews: readonly MaterializedViewData[];
  readonly sequences: readonly SequenceData[];
  readonly tables: readonly TableData[];
}

const byName = <A extends { readonly name: string }>(items: readonly A[]): readonly A[] =>
  items.toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

/** The rows, sequence positions and populated flags of the managed scope. */
export const readData = (
  session: PostgresSession,
  scope: readonly string[],
): Effect.Effect<BaselineData, PostgresExecutionError> =>
  Effect.gen(function* () {
    const relations = yield* catalogQuery(
      session,
      "relations with data",
      `SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind,
        c.relispopulated AS populated ${managedRelations(scope, "'r', 'p', 'm'")}`,
    );
    const tables = yield* Effect.forEach(
      relations.filter((row) => row["kind"] !== "m"),
      (row) => {
        const [schema, name] = [String(row["schema"]), String(row["name"])];
        // A reserved alias, so that no column can hide the whole row.
        return Effect.map(
          catalogQuery(
            session,
            `rows of ${schema}.${name}`,
            `SELECT count(*)::text AS rows,
              md5(string_agg(__uncutsql_row::text, E'\\n'
                ORDER BY __uncutsql_row::text COLLATE "C")) AS digest
            FROM ONLY ${qualified(schema, name)} AS __uncutsql_row`,
          ),
          ([data]): TableData => ({
            digest: data!["digest"] === null ? null : String(data!["digest"]),
            name: `${schema}.${name}`,
            rows: String(data!["rows"]),
          }),
        );
      },
    );
    const sequences = (yield* readPositions(session, scope)).map(
      ({ column, name, next, schema, table }): SequenceData => ({
        name: table === null ? `${schema}.${name}` : `${schema}.${table}.${column}`,
        next,
      }),
    );
    const materializedViews = relations
      .filter((row) => row["kind"] === "m")
      .map((row): MaterializedViewData => ({
        name: `${String(row["schema"])}.${String(row["name"])}`,
        populated: row["populated"] === true,
      }));
    return {
      materializedViews: byName(materializedViews),
      sequences: byName(sequences),
      tables: byName(tables),
    };
  });

/** What the restore check compares of one replayed tip (ADR 0033 Decision 3). */
export interface ReplayedState {
  readonly data: BaselineData;
  readonly fingerprint: CatalogFingerprint;
  readonly model: DatabaseSchema;
}

/**
 * The fingerprint's object lines, or else core's model diff; a difference neither can name is still
 * listed.
 */
const schemaDifferences = (expected: ReplayedState, actual: ReplayedState) =>
  Effect.gen(function* () {
    const described = describeDifferences(expected.fingerprint, actual.fingerprint);
    if (described.length) {
      return described;
    }
    const { changes } = yield* diffDatabases(expected.model, actual.model).pipe(
      Effect.mapError(
        (error) =>
          new PostgresExecutionError({
            message: `Cannot compare the restored baseline: ${error.message}`,
          }),
      ),
    );
    if (changes.length) {
      return changes.map(describeChange);
    }
    const entries = (Object.keys(actual.fingerprint) as (keyof CatalogFingerprint)[])
      .filter((key) => !isDeepStrictEqual(actual.fingerprint[key], expected.fingerprint[key]))
      .map((key) => `changed catalog entry ${key}`);
    return isDeepStrictEqual(actual.model, expected.model)
      ? entries
      : [...entries, "changed canonical model"];
  });

/** A line for each item of both lists that differs. An item on one side only differs in schema. */
const changed = <A extends { readonly name: string }>(
  expected: readonly A[],
  actual: readonly A[],
  line: (before: A, after: A) => string | undefined,
): readonly string[] => {
  const restored = new Map(actual.map((item) => [item.name, item]));
  return expected.flatMap((before) => {
    const after = restored.get(before.name);
    return (after && line(before, after)) ?? [];
  });
};

const rowCount = (rows: string) => `${rows} ${rows === "1" ? "row" : "rows"}`;

const population = (populated: boolean) => (populated ? "populated" : "not populated");

const dataDifferences = (expected: BaselineData, actual: BaselineData): readonly string[] => [
  ...changed(expected.tables, actual.tables, (before, after) => {
    if (before.rows !== after.rows) {
      return `changed rows of table ${before.name}: ${rowCount(after.rows)} instead of ${before.rows}`;
    }
    return before.digest === after.digest
      ? undefined
      : `changed rows of table ${before.name}: contents`;
  }),
  ...changed(expected.sequences, actual.sequences, (before, after) =>
    before.next === after.next
      ? undefined
      : `changed position of sequence ${before.name}: ${after.next} instead of ${before.next}`,
  ),
  ...changed(expected.materializedViews, actual.materializedViews, (before, after) =>
    before.populated === after.populated
      ? undefined
      : `changed population of materialized view ${before.name}: ${population(after.populated)} instead of ${population(before.populated)}`,
  ),
];

/**
 * ADR 0033 Decision 3: one line per difference of the restored baseline (`actual`) from the replayed
 * prefix (`expected`); none when model, fingerprint and data are identical.
 */
export const restoreDifferences = (
  expected: ReplayedState,
  actual: ReplayedState,
): Effect.Effect<readonly string[], PostgresExecutionError> =>
  Effect.map(schemaDifferences(expected, actual), (lines) => [
    ...lines,
    ...dataDifferences(expected.data, actual.data),
  ]);
