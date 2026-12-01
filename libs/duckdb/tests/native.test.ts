// Native DuckDB checks (ADR 0013, Decision 7), run in-process against @duckdb/node-api 2.0.1-r.1.
// Each check opens its own in-memory instance.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";

import type { DuckDBConnection } from "@duckdb/node-api";
import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";

import {
  expression,
  fromDatabaseSchema,
  schema,
  toDatabaseSchema,
  typeName,
} from "../src/index.ts";
import type { Statement } from "../src/index.ts";
import { formatDataType, toDataType } from "../src/model/data-type.ts";
import { resolveTableColumns } from "../src/semantic/columns.ts";
import {
  columnNameKeywords,
  reservedKeywords,
  trivia,
  typeFunctionKeywords,
  unreservedKeywords,
} from "../src/tokens.ts";
import { schemas } from "./conformance/corpus.ts";
import { catalogSnapshot, columnTypes } from "./native/catalog.ts";
import type { CatalogSnapshot } from "./native/catalog.ts";
import {
  bindingsUnavailable,
  instanceOptions,
  nativeEngine,
  offReason,
  pinnedVersion,
  resolveEngineConfig,
} from "./native/engine.ts";
import type { BindingsLoader } from "./native/engine.ts";
import { migrationTests } from "./native/migrations.ts";
import type { Case } from "./native/probes.ts";
import {
  abortedTransactionCases,
  addColumnCases,
  alteredTable,
  alterFormCases,
  catalogLoad,
  chainingCases,
  columnRefusalCases,
  commentCases,
  constraintHistoryProbe,
  crossProcessLockProbe,
  dataCastCases,
  dataTypeProbe,
  dataTypeSources,
  declaredTable,
  defaultAutoloadProbe,
  evaluate,
  expectedAlteredHistory,
  expectedCrossProcessLocks,
  expectedDeclaredHistory,
  expectedDefaultAutoload,
  expectedFiles,
  expectedInProcessLocks,
  expectedKeywordCounts,
  expectedOptions,
  expectedPlacementSql,
  expectedSettings,
  extensionCases,
  fileProbe,
  foldedNameCases,
  foreignKeyBlockingCases,
  foreignKeyBookkeepingCases,
  foreignKeyCases,
  guardCases,
  identityCases,
  indexBlockingCases,
  inProcessLockProbe,
  interruptedProbe,
  introspectionCases,
  keyAlterCases,
  keyCases,
  keywordLists,
  keywordProbe,
  namedConstraintCases,
  nameSpaceCases,
  nestedAlterCases,
  nestedKeyTable,
  nestedTypeCases,
  optionProbe,
  outcome,
  outcomes,
  placementProbe,
  precedencePairs,
  quotingCases,
  rebuildProbe,
  rebuildSetup,
  rebuildStatements,
  rebuiltCases,
  rollbackProbe,
  rows,
  sameInstanceCases,
  settingsProbe,
  staleViewCases,
  stringCases,
  transactionalStatements,
  twoConnectionOutcomes,
  versionProbe,
  viewSqlCases,
} from "./native/probes.ts";
import {
  decimalBoundCases,
  enumCases,
  expectedInfiniteDate,
  expectedRepresentations,
  functionCases,
  generatedCases,
  generatedTable,
  infiniteDateProbe,
  integerBoundCases,
  literalCases,
  nameResolutionCases,
  nestedValueCases,
  nullabilityCases,
  nullabilityTable,
  realCases,
  representationProbe,
  semanticForeignKeyCases,
  semanticKeyCases,
  temporalCases,
} from "./native/semantic.ts";

const engine = nativeEngine();

const keywordArrays: Readonly<Record<string, readonly string[]>> = {
  column_name: columnNameKeywords,
  reserved: reservedKeywords,
  type_function: typeFunctionKeywords,
  unreserved: unreservedKeywords,
};

/** A check against the native engine, skipped with its reason under `UNCUTSQL_DUCKDB=off`. */
const native = (name: string, body: (context: TestContext) => Promise<void>): void => {
  test(name, { skip: engine.skip }, body);
};

// ---------------------------------------------------------------------------
// 1. Version and settings (P1, P2): always the first test.

native(`the engine is the pinned DuckDB ${pinnedVersion} with the assumed settings`, async () => {
  const observed = await engine.withInstance(async (connection) => ({
    legacyParser: await rows(
      connection,
      "SELECT value FROM duckdb_settings() WHERE name = 'enable_legacy_parser'",
    ),
    preserveIdentifierCase: await outcome(
      connection,
      "SELECT current_setting('preserve_identifier_case')",
    ),
    version: await versionProbe(connection),
  }));
  assert.equal(observed.version, pinnedVersion);
  assert.equal(observed.preserveIdentifierCase, "preserve_case");
  assert.ok(
    observed.legacyParser.length === 0 || observed.legacyParser[0]?.["value"] === "false",
    `enable_legacy_parser is false or absent, got ${JSON.stringify(observed.legacyParser)}`,
  );
});

// ---------------------------------------------------------------------------
// 2. Keywords (P4): duckdb_keywords() equals src/lexer/keywords.ts, category by category.

native("duckdb_keywords() equals the keyword arrays, category by category", async () => {
  const observed = await engine.withInstance(keywordLists);
  assert.deepEqual(Object.keys(observed), Object.keys(keywordArrays));
  for (const [category, words] of Object.entries(keywordArrays)) {
    assert.deepEqual(observed[category], [...words].sort(), category);
  }
});

// ---------------------------------------------------------------------------
// Fixtures of tests/fixtures/schema/.

const fixtures = new URL("./fixtures/schema/", import.meta.url);

const filesOf = (directory: string): readonly string[] =>
  globSync("*.sql", { cwd: new URL(`${directory}/`, fixtures) })
    .map((file) => `${directory}/${file}`)
    .toSorted();

const source = (file: string): string => readFileSync(new URL(file, fixtures), "utf8");

const schemaText = document(schema, trivia);

const parseSchema = (text: string): readonly Statement[] =>
  Effect.runSync(schemaText.decode(text)) as readonly Statement[];

/** `ok`, or `error <first line of the message>`, for a whole script. */
const execute = async (connection: DuckDBConnection, sql: string): Promise<string> => {
  try {
    await connection.run(sql);
    return "ok";
  } catch (cause) {
    return `error ${(cause instanceof Error ? cause.message : String(cause)).split("\n")[0]}`;
  }
};

const runFixture = (file: string): Promise<string> =>
  engine.withInstance((connection) => execute(connection, source(file)));

// ---------------------------------------------------------------------------
// 3. Acceptance oracle.

native("3: valid and out-of-scope fixtures execute; invalid ones fail", async () => {
  for (const file of [...filesOf("valid"), ...filesOf("rejected/out-of-scope")]) {
    assert.equal(await runFixture(file), "ok", file);
  }
  for (const file of filesOf("rejected/invalid")) {
    assert.match(await runFixture(file), /^error /, file);
  }
});

// ---------------------------------------------------------------------------
// 4. Formatting fidelity: a fixture and its formatted form give equal catalogs.

native("4: every valid fixture and its formatting give equal catalog snapshots", async () => {
  for (const file of filesOf("valid")) {
    const text = source(file);
    const formatted = Effect.runSync(schemaText.encode(parseSchema(text)));
    const snapshot = (sql: string) =>
      engine.withInstance(async (connection) => {
        assert.equal(await execute(connection, sql), "ok", `${file}: ${sql}`);
        return catalogSnapshot(connection);
      });
    const original = await snapshot(text);
    assert.ok(original.tables.length > 0, file);
    assert.deepEqual(await snapshot(formatted), original, file);
  }
});

// ---------------------------------------------------------------------------
// 5. Model fidelity: a fixture and the statements of its JSON-restored model give equal catalogs.

/**
 * The snapshot without `duckdb_tables().sql`, which keeps the placement of single-column keys
 * (P7), and without `duckdb_views().sql`, which keeps the spelling of names DuckDB resolves
 * case-insensitively and the qualification of the view. The model records neither (ADR 0013
 * Decision 6): `fromDatabaseSchema` writes every key as a table constraint, qualifies every view
 * and writes folded names. View columns stay in the snapshot, so their names and types must hold.
 */
const withoutPlacement = (snapshot: CatalogSnapshot): CatalogSnapshot => ({
  ...snapshot,
  tables: snapshot.tables.map(({ sql: _sql, ...rest }) => rest),
  views: snapshot.views.map(({ sql: _sql, ...rest }) => rest),
});

native("5: every valid fixture and its restored model give equal catalog snapshots", async () => {
  for (const file of filesOf("valid")) {
    const text = source(file);
    const model = Effect.runSync(toDatabaseSchema(parseSchema(text)));
    const restored = Effect.runSync(
      Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), (statements) =>
        schemaText.encode(statements),
      ),
    );
    const snapshot = (sql: string) =>
      engine.withInstance(async (connection) => {
        assert.equal(await execute(connection, sql), "ok", `${file}: ${sql}`);
        return withoutPlacement(await catalogSnapshot(connection));
      });
    const original = await snapshot(text);
    assert.ok(original.tables.length > 0, file);
    assert.deepEqual(await snapshot(restored), original, file);
  }
});

// ---------------------------------------------------------------------------
// 6. Type text: duckdb_columns().data_type is the model type as formatted.

native(
  "6: data_type of every valid fixture column equals formatDataType(toDataType(type))",
  async () => {
    for (const file of filesOf("valid")) {
      const expected: (readonly [string, string, string, string])[] = [];
      // View columns have no declared type.
      const views = new Set<string>();
      for (const statement of parseSchema(source(file))) {
        if (statement._tag === "CreateView") {
          views.add(JSON.stringify([statement.schema ?? "main", statement.name]));
        }
        if (statement._tag !== "CreateTable") {
          continue;
        }
        for (const element of statement.elements) {
          if (element._tag === "ColumnDefinition") {
            expected.push([
              statement.schema ?? "main",
              statement.name,
              element.name,
              Effect.runSync(formatDataType(toDataType(element.type))),
            ]);
          }
        }
      }
      const observed = await engine.withInstance(async (connection) => {
        assert.equal(await execute(connection, source(file)), "ok", file);
        return (await columnTypes(connection)).filter(
          ([schemaName, table]) => !views.has(JSON.stringify([schemaName, table])),
        );
      });
      const order = (row: readonly string[]) => JSON.stringify(row);
      assert.deepEqual(observed.map(order).toSorted(), expected.map(order).toSorted(), file);
    }
  },
);

native("two checks never share an instance", async () => {
  await engine.withInstance((connection) => outcome(connection, "CREATE TABLE shared (x INTEGER)"));
  const tables = await engine.withInstance((connection) =>
    outcome(connection, "SELECT count(*) FROM duckdb_tables()"),
  );
  assert.equal(tables, "0");
});

// ---------------------------------------------------------------------------
// Migrations (ADR 0014 Decision 8, items 1 and 2): corpus migrations and pair cases.

migrationTests(native, engine, schemas);

// ---------------------------------------------------------------------------
// Probes.

native("P1: version() is the pinned string", async () => {
  assert.equal(await engine.withInstance(versionProbe), "v2.0.1");
});

native(
  "P2: preserve_identifier_case is preserve_case and enable_legacy_parser is absent",
  async () => {
    assert.deepEqual(await engine.withInstance(settingsProbe), expectedSettings);
  },
);

/** Runs the cases in order on one fresh instance and compares every outcome. */
const observe = (cases: readonly Case[]) =>
  engine.withInstance((connection) => outcomes(connection, cases));

native("P3: block comments nest, unterminated comments fail, -- may end the input", async () => {
  assert.deepEqual(await observe(commentCases), commentCases);
});

native("P4: duckdb_keywords() has four categories with the recorded counts", async () => {
  assert.deepEqual(await engine.withInstance(keywordProbe), expectedKeywordCounts);
});

native("P5: backslashes are literal and adjacent literals need a line break", async () => {
  assert.deepEqual(await observe(stringCases), stringCases);
});

native(
  "P6: backtick and double-quote names are the same catalog name, case-insensitive",
  async () => {
    assert.deepEqual(await observe(quotingCases), quotingCases);
  },
);

native(
  "P7: declared constraint names are dropped; column and table forms are indistinguishable",
  async () => {
    assert.deepEqual(await observe(namedConstraintCases), namedConstraintCases);
    const placement = await engine.withInstance(placementProbe);
    assert.equal(placement.column, placement.table);
    assert.deepEqual(placement.sql, expectedPlacementSql);
  },
);

native(
  "P9: only RESTRICT and NO ACTION are accepted, foreign keys stay in one schema and reference a key",
  async () => {
    assert.deepEqual(await observe(foreignKeyCases), foreignKeyCases);
  },
);

native(
  "P10: nested-type values are not keys, expressions over them are, and the parser does not pre-empt",
  async () => {
    assert.deepEqual(await observe(keyCases), keyCases);
    // The server alone refuses nested-type keys: the parser and the model accept them.
    const refused = keyCases.filter(([, result]) => result.startsWith("error Invalid type"));
    assert.ok(refused.length >= 10);
    for (const [sql] of refused) {
      const text = sql.startsWith("CREATE INDEX") ? `${nestedKeyTable}; ${sql}` : sql;
      assert.ok(
        Result.isSuccess(Effect.runSync(Effect.result(toDatabaseSchema(parseSchema(text))))),
        sql,
      );
    }
  },
);

native(
  "P12: duckdb_views().sql is DuckDB's rendering, equal for every valid fixture and its formatting",
  async () => {
    assert.deepEqual(await observe(viewSqlCases), viewSqlCases);
    let compared = 0;
    for (const file of filesOf("valid")) {
      const text = source(file);
      const views = (sql: string) =>
        engine.withInstance(async (connection) => {
          assert.equal(await execute(connection, sql), "ok", `${file}: ${sql}`);
          return rows(
            connection,
            "SELECT schema_name, view_name, sql FROM duckdb_views() WHERE NOT internal ORDER BY ALL",
          );
        });
      const original = await views(text);
      compared += original.length;
      assert.deepEqual(await views(Effect.runSync(schemaText.encode(parseSchema(text)))), original);
    }
    assert.ok(compared >= 8, `${compared} views compared`);
  },
);

native("P14: tables and views share a name space per schema; indexes have their own", async () => {
  assert.deepEqual(await observe(nameSpaceCases), nameSpaceCases);
});

native("P13: GENERATED … AS IDENTITY is rejected", async () => {
  assert.deepEqual(await observe(identityCases), identityCases);
});

native(
  "P8: inline ENUM is accepted, LIST(T) is not, T[3][] is a LIST of T[3], and data_type is the canonical spelling",
  async () => {
    assert.deepEqual(await observe(nestedTypeCases), nestedTypeCases);
    const observed = await engine.withInstance((connection) =>
      dataTypeProbe(connection, dataTypeSources),
    );
    const canonical = dataTypeSources.map((source) => {
      const decoded = Effect.runSync(typeName.decode({ offset: 0, source }));
      return Effect.runSync(typeName.encode(decoded.value));
    });
    assert.deepEqual(observed, canonical);
  },
);

native(
  "P11: every adjacent precedence pair groups as the table says, and the codec agrees",
  async () => {
    const codec = document(expression);
    const parse = (source: string) => Effect.runSync(codec.decode(source));
    await engine.withInstance(async (connection) => {
      for (const pair of precedencePairs) {
        const observed = {
          other: await evaluate(connection, pair.other),
          source: await evaluate(connection, pair.source),
          table: await evaluate(connection, pair.table),
        };
        assert.deepEqual(
          observed,
          { other: pair.otherValue, source: pair.value, table: pair.value },
          pair.pair,
        );
        assert.notEqual(pair.value, pair.otherValue, pair.pair);
        // The codec groups the source as the table does, and its formatting keeps the value.
        const value = parse(pair.source);
        assert.deepEqual(value, parse(pair.table), pair.pair);
        assert.notDeepEqual(value, parse(pair.other), pair.pair);
        const formatted = Effect.runSync(codec.encode(value));
        assert.equal(await evaluate(connection, formatted), pair.value, formatted);
      }
      for (const [source, expected, ours] of chainingCases) {
        assert.equal(await evaluate(connection, source), expected, source);
        const decoded = Effect.runSync(Effect.result(codec.decode(source)));
        assert.equal(Result.isSuccess(decoded), ours, source);
        if (Result.isSuccess(decoded)) {
          const formatted = Effect.runSync(codec.encode(decoded.success));
          assert.equal(await evaluate(connection, formatted), expected, formatted);
        }
      }
    });
  },
);

native("P16: struct field and union tag names differing only by case are rejected", async () => {
  assert.deepEqual(await observe(foldedNameCases), foldedNameCases);
});

native(
  "P15: autoloading is on by default and off per instance, where INET then fails",
  async () => {
    assert.deepEqual(await defaultAutoloadProbe(), expectedDefaultAutoload);
    assert.deepEqual(await observe(extensionCases), extensionCases);
  },
);

// ---------------------------------------------------------------------------
// ADR 0014 probes P17–P32 (migrations and the driver).

native("P17: ALTER TABLE forms, one action per statement", async () => {
  assert.deepEqual(await observe(alterFormCases), alterFormCases);
});

native("P18: ADD COLUMN constraints, and NOT NULL on empty and nonempty tables", async () => {
  assert.deepEqual(await observe(addColumnCases), addColumnCases);
});

native("P19: key, check and foreign-key ALTERs, and DROP CONSTRAINT", async () => {
  assert.deepEqual(await observe(keyAlterCases), keyAlterCases);
});

native("P20: an explicit index blocks alterations of its table", async () => {
  assert.deepEqual(await observe(indexBlockingCases), indexBlockingCases);
});

native("P21: a referencing foreign key blocks alterations and DROP TABLE", async () => {
  assert.deepEqual(await observe(foreignKeyBlockingCases), foreignKeyBlockingCases);
});

native("P22: column-level refusals and the DROP COLUMN position rule", async () => {
  assert.deepEqual(await observe(columnRefusalCases), columnRefusalCases);
});

native("P23: views block nothing and go stale", async () => {
  assert.deepEqual(await observe(staleViewCases), staleViewCases);
});

native(
  "P24: foreign-key bookkeeping after renames, and a parent rebuilt with its children on a file",
  async () => {
    assert.deepEqual(await observe(foreignKeyBookkeepingCases), foreignKeyBookkeepingCases);
    assert.deepEqual(await rebuildProbe(), {
      after: rebuiltCases,
      rebuild: rebuildStatements,
      setup: rebuildSetup,
    });
  },
);

native("P25: nested-type actions and casts", async () => {
  assert.deepEqual(await observe(nestedAlterCases), nestedAlterCases);
});

native("P26: casts are checked against the data", async () => {
  assert.deepEqual(await observe(dataCastCases), dataCastCases);
});

native(
  "P27: ROLLBACK undoes every statement, a failure aborts the transaction and COMMIT commits nothing",
  async () => {
    assert.deepEqual(await engine.withInstance(rollbackProbe), {
      changed: true,
      restored: true,
      rows: "{'a': 1, 'b': 1, 'c': 1, 'd': 1, 's': {'x': 1}}",
      statements: transactionalStatements.map((sql): Case => [sql, "ok"]),
    });
    assert.deepEqual(await observe(abortedTransactionCases), abortedTransactionCases);
    // A process that exits inside a transaction leaves a .wal; reopening keeps only the commit.
    assert.deepEqual(await interruptedProbe(), {
      status: 0,
      tables: "committed",
      values: "1",
      wal: true,
    });
  },
);

native("P28: the error() guard, and an insert from a second connection", async () => {
  assert.deepEqual(await observe(guardCases), guardCases);
  assert.deepEqual(await twoConnectionOutcomes(sameInstanceCases), sameInstanceCases);
});

native("P29: file creation, open errors and locks across and within processes", async () => {
  assert.deepEqual(await fileProbe(), expectedFiles);
  assert.deepEqual(await crossProcessLockProbe(), expectedCrossProcessLocks);
  assert.deepEqual(await inProcessLockProbe(), expectedInProcessLocks);
});

native("P30: instance options and the settings of a default instance", async () => {
  assert.deepEqual(await optionProbe(), expectedOptions);
});

native("P31: duckdb_* columns, derived names and constraint_index", async () => {
  assert.deepEqual(await observe(introspectionCases), introspectionCases);
  // Fresh instances: constraint_index follows the table's history; sql does not.
  assert.deepEqual(
    await engine.withInstance((connection) => constraintHistoryProbe(connection, alteredTable)),
    expectedAlteredHistory,
  );
  assert.deepEqual(
    await engine.withInstance((connection) => constraintHistoryProbe(connection, declaredTable)),
    expectedDeclaredHistory,
  );
});

native("P32: the catalog snapshot over 30 tables, indexes and views", async (context) => {
  const timings = await engine.withInstance(async (connection) => {
    for (const sql of catalogLoad) {
      await connection.run(sql);
    }
    const time = async () => {
      const start = performance.now();
      const snapshot = await catalogSnapshot(connection);
      assert.equal(snapshot.tables.length, 30);
      assert.equal(snapshot.views.length, 30);
      assert.equal(snapshot.indexes.length, 30);
      return performance.now() - start;
    };
    const first = await time();
    const warm: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      warm.push(await time());
    }
    return { first, warm: Math.min(...warm) };
  });
  context.diagnostic(
    `catalog snapshot: first ${timings.first.toFixed(1)} ms, warm ${timings.warm.toFixed(1)} ms`,
  );
  // A generous bound: the ADR measured about 7 ms first and 3 ms warm.
  assert.ok(timings.first < 1000, `first read took ${timings.first} ms`);
  assert.ok(timings.warm < 1000, `warm read took ${timings.warm} ms`);
});

// ---------------------------------------------------------------------------
// ADR 0015 probes P33–P36 and P44 (semantic resolution).

native(
  "P33: integer bounds store exactly and one beyond fails; decimal rounding and range; nan and inf",
  async () => {
    assert.deepEqual(await observe(integerBoundCases), integerBoundCases);
    assert.deepEqual(await observe(decimalBoundCases), decimalBoundCases);
    assert.deepEqual(await observe(realCases), realCases);
  },
);

native("P34: TIME '24:00:00' and infinite DATE and TIMESTAMP", async () => {
  assert.deepEqual(await observe(temporalCases), temporalCases);
});

native(
  "P35: NULL elements, fields and map values; map keys; array length; struct fields",
  async () => {
    assert.deepEqual(await observe(nestedValueCases), nestedValueCases);
  },
);

native("P36: ENUM refuses a non-member and a case variant of a member", async () => {
  assert.deepEqual(await observe(enumCases), enumCases);
});

/** The facts of the columns of a one-table document, as the resolver derives them. */
const columnFacts = (text: string) =>
  resolveTableColumns(Effect.runSync(toDatabaseSchema(parseSchema(text))).tables[0]!, []).columns;

/** The resolver's nullability in the form of `isNullable`. */
const resolvedNullable = (text: string): string =>
  columnFacts(text)
    .map(
      ({ name, readNullable }) =>
        `${name}=${readNullable.status === "known" && readNullable.value ? "YES" : "NO"}`,
    )
    .join(",");

native(
  "P37: omission with and without NOT NULL, explicit NULL with a default, is_nullable",
  async () => {
    assert.deepEqual(await observe(nullabilityCases), nullabilityCases);
    assert.equal(resolvedNullable(nullabilityTable), nullabilityCases[1]?.[1]);
  },
);

native("P38: usable literal defaults store their value; counterparts fail at insert", async () => {
  assert.deepEqual(await observe(literalCases), literalCases);
});

native("P39: each function default stores a non-NULL value on omission", async () => {
  assert.deepEqual(await observe(functionCases), functionCases);
});

native(
  "P40: generated columns refuse writes, constraints and DEFAULT, and are nullable",
  async () => {
    assert.deepEqual(await observe(generatedCases), generatedCases);
    assert.equal(resolvedNullable(generatedTable), generatedCases[1]?.[1]);
  },
);

native(
  "P41: several NULLs under UNIQUE, unique-index enforcement, refused nested-type keys",
  async () => {
    assert.deepEqual(await observe(semanticKeyCases), semanticKeyCases);
  },
);

native(
  "P42: foreign keys need the in-order columns of a key constraint and equal types",
  async () => {
    assert.deepEqual(await observe(semanticForeignKeyCases), semanticForeignKeyCases);
  },
);

native("P43: current_schema() is main and unqualified names resolve only there", async () => {
  assert.deepEqual(await observe(nameResolutionCases), nameResolutionCases);
});

native("P44: getRowObjectsJS() representation of every type of Decision 2", async () => {
  assert.deepEqual(await engine.withInstance(representationProbe), expectedRepresentations);
  assert.equal(await engine.withInstance(infiniteDateProbe), expectedInfiniteDate);
});

// ---------------------------------------------------------------------------
// Configuration paths: these always run.

test("the in-process engine is the default", () => {
  assert.deepEqual(resolveEngineConfig({}), { kind: "in-process" });
  assert.deepEqual(resolveEngineConfig({ UNCUTSQL_DUCKDB: "" }), { kind: "in-process" });
  assert.equal(nativeEngine({}).skip, false);
});

test("UNCUTSQL_DUCKDB=off skips every native test with the exact reason", async () => {
  assert.equal(
    offReason,
    "UNCUTSQL_DUCKDB=off: native DuckDB tests are disabled (unset it to run them)",
  );
  const off = nativeEngine({ UNCUTSQL_DUCKDB: "off" });
  assert.deepEqual(off.config, { kind: "off", reason: offReason });
  assert.equal(off.skip, offReason);
  await assert.rejects(
    off.withInstance(async () => undefined),
    (error: Error) => error.message === offReason,
  );
});

test("any other UNCUTSQL_DUCKDB value is a configuration error", () => {
  for (const value of ["on", "OFF", "skip", "1"]) {
    assert.throws(
      () => nativeEngine({ UNCUTSQL_DUCKDB: value }),
      (error: Error) =>
        error.message === `UNCUTSQL_DUCKDB must be "off" or unset, got ${JSON.stringify(value)}`,
    );
  }
});

test("a failing bindings load fails the check with the remedy", async () => {
  const cause = new Error("Cannot find module '@duckdb/node-bindings-test-platform'");
  const failing: BindingsLoader = () => Promise.reject(cause);
  await assert.rejects(
    nativeEngine({}, failing).withInstance(async () => undefined),
    (error: Error) => {
      assert.equal(error.cause, cause);
      assert.match(error.message, /could not load: Cannot find module/);
      assert.match(error.message, /@duckdb\/node-bindings-<os>-<cpu> optional dependency/);
      assert.match(error.message, /set UNCUTSQL_DUCKDB=off/);
      return true;
    },
  );
  assert.equal(bindingsUnavailable(undefined).message.includes("no error reported"), true);
});

test("every instance disables extension autoloading and autoinstalling", () => {
  assert.deepEqual(instanceOptions, {
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "false",
  });
});
