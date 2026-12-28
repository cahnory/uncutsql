// Parser, formatter and language-service baseline for the dialect roadmap (DIA-01).
// Run with `pnpm bench:dialects [--runs N] [--warmup N] [--tables N]`.
// Results are recorded in docs/dialects-baseline.md; keep the method stable so numbers stay comparable.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { arch, cpus, platform, release } from "node:os";
import { relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

import { Effect, Result } from "effect";

import { completionCandidates, orderSchemaDocuments } from "../../libs/core/src/index.ts";
import type { LanguageService } from "../../libs/core/src/language-service.ts";
import { dialect as mysql } from "../../libs/mysql/src/index.ts";
import type { Statement as MysqlStatement } from "../../libs/mysql/src/index.ts";
// libs/postgresql resolves the same `effect` copy as libs/sqlite.
import { dialect as postgresql } from "../../libs/postgresql/src/index.ts";
import type { Statement as PostgresqlStatement } from "../../libs/postgresql/src/index.ts";
import { languageService as postgresqlService } from "../../libs/postgresql/src/language-service.ts";
import { schema, toDatabaseSchema } from "../../libs/sqlite/src/index.ts";
import type { Statement } from "../../libs/sqlite/src/index.ts";
import { languageService } from "../../libs/sqlite/src/language-service.ts";

// Defaults are the recorded baseline parameters. The synthetic document has its own (smaller)
// iteration counts, chosen when one parse took over a minute and kept for comparability. Before any synthetic sample,
// the demo runs warm up the JIT and the correctness checks in `benchmark` exercise every
// synthetic code path once (two parses, two encodes, one lowering).
const { values: options } = parseArgs({
  options: {
    "mysql-tables": { default: "25", type: "string" },
    "postgresql-tables": { default: "25", type: "string" },
    runs: { default: "30", type: "string" },
    "synthetic-runs": { default: "3", type: "string" },
    "synthetic-warmup": { default: "0", type: "string" },
    tables: { default: "200", type: "string" },
    warmup: { default: "5", type: "string" },
  },
});
const integer = (name: keyof typeof options, min: number) => {
  const value = Number(options[name]);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`--${name} must be an integer >= ${min}`);
  }
  return value;
};
interface Iterations {
  runs: number;
  warmup: number;
}
const demoIterations: Iterations = { runs: integer("runs", 1), warmup: integer("warmup", 0) };
const syntheticIterations: Iterations = {
  runs: integer("synthetic-runs", 1),
  warmup: integer("synthetic-warmup", 0),
};
const tableCount = integer("tables", 2);
const mysqlTableCount = integer("mysql-tables", 2);
const postgresqlTableCount = integer("postgresql-tables", 2);

const root = resolve(import.meta.dirname, "../..");

// MySQL language-service preflight (MYF-02, PD-10 Slice A): the service is consumed through the
// package exports, not an internal relative path. This script sits outside the workspace packages,
// so the bare `@uncutsql/mysql` specifiers do not resolve from here — the root node_modules links
// no workspace packages. Resolution is anchored at the package itself, where Node's self-reference
// reads the very exports map a consumer uses. Both entry points must resolve through it, name the
// same service instance, and expose exactly `analyze` and `complete`; `name` stays absent, so
// measuring the service activates no rename. Any resolution or contract failure throws here,
// before any measurement runs.
const mysqlPackageRequire = createRequire(resolve(root, "libs/mysql/package.json"));
const mysqlRootModule = mysqlPackageRequire(
  "@uncutsql/mysql",
) as typeof import("../../libs/mysql/src/index.ts");
const mysqlSubpathModule = mysqlPackageRequire(
  "@uncutsql/mysql/language-service",
) as typeof import("../../libs/mysql/src/language-service.ts");
if (mysqlRootModule.languageService !== mysqlSubpathModule.languageService) {
  throw new Error(
    "@uncutsql/mysql and @uncutsql/mysql/language-service must name the same languageService",
  );
}
const mysqlService = mysqlSubpathModule.languageService;
const mysqlServiceMethods = Object.keys(mysqlService).sort().join(", ");
if (mysqlServiceMethods !== "analyze, complete") {
  throw new Error(
    `the MySQL languageService must expose exactly analyze and complete, found: ${mysqlServiceMethods}`,
  );
}
if (typeof mysqlService.analyze !== "function" || typeof mysqlService.complete !== "function") {
  throw new Error("the MySQL languageService must expose analyze and complete functions");
}
if ("name" in mysqlService) {
  throw new Error("the MySQL languageService must not expose name in this slice");
}

// Deterministic synthetic schema: every choice derives from the table index, never from randomness.
const columnTypes = [
  "INTEGER",
  "TEXT",
  "REAL",
  "BLOB",
  "NUMERIC",
  "VARCHAR(255)",
  "DECIMAL(10, 2)",
  "BOOLEAN",
] as const;
// STRICT tables only accept these type names.
const strictColumnTypes = ["INTEGER", "TEXT", "REAL", "BLOB", "ANY", "INT"] as const;

const hasView = (t: number) => t > 0 && t % 2 === 0;
const hasTrigger = (t: number) => t % 3 === 0;

/** Statements emitted by `synthesize`: a table, two indexes, and an optional view and trigger. */
const synthesizedStatements = (tables: number) => {
  let count = 0;
  for (let t = 0; t < tables; t++) {
    count += 3 + Number(hasView(t)) + Number(hasTrigger(t));
  }
  return count;
};

const synthesize = (tables: number) => {
  const parts: string[] = [];
  for (let t = 0; t < tables; t++) {
    const name = `table_${t}`;
    const strict = t % 4 === 0;
    const types = strict ? strictColumnTypes : columnTypes;
    const columns = [
      "  id INTEGER PRIMARY KEY AUTOINCREMENT",
      "  code TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(code) BETWEEN 1 AND 32)",
      "  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'deleted'))",
      "  created_at TEXT NOT NULL DEFAULT (datetime('now'))",
    ];
    for (let c = 0; c < 4 + (t % 5); c++) {
      const type = types[(t + c) % types.length]!;
      const constraint =
        c % 3 === 0
          ? " NOT NULL DEFAULT 0"
          : c % 3 === 1
            ? " DEFAULT NULL"
            : ` CHECK (attr_${c} IS NOT NULL OR id > 0)`;
      columns.push(`  attr_${c} ${type}${constraint}`);
    }
    const constraints: string[] = [];
    if (t > 0) {
      columns.push(`  parent_id INTEGER REFERENCES table_${t - 1}(id) ON DELETE CASCADE`);
    }
    if (t > 1) {
      columns.push("  other_id INTEGER", "  other_code TEXT");
      constraints.push(
        `  CONSTRAINT fk_${name}_other FOREIGN KEY (other_id) REFERENCES table_${Math.floor(t / 2)}(id) ON UPDATE NO ACTION ON DELETE SET NULL`,
        `  UNIQUE (other_id, other_code)`,
      );
    }
    constraints.push(`  CHECK (created_at <> '' AND (status = 'active' OR id >= 0))`);
    parts.push(
      `-- Table ${t}\nCREATE TABLE ${name} (\n${[...columns, ...constraints].join(",\n")}\n)${strict ? " STRICT" : ""};`,
      `CREATE ${t % 2 === 0 ? "UNIQUE " : ""}INDEX ${name}_code_idx ON ${name} (code, created_at DESC);`,
      `CREATE INDEX ${name}_status_idx ON ${name} (status) WHERE status <> 'deleted';`,
    );
    if (hasView(t)) {
      parts.push(
        `CREATE VIEW ${name}_summary (id, code, label, children) AS\n` +
          `SELECT t.id, t.code,\n` +
          `  CASE WHEN t.status = 'active' THEN 'on' WHEN t.status = 'archived' THEN 'old' ELSE 'off' END,\n` +
          `  (SELECT count(*) FROM table_${t + 1 < tables ? t + 1 : t - 1} AS c WHERE c.parent_id = t.id)\n` +
          `FROM ${name} AS t\n` +
          `WHERE t.id IN (SELECT parent_id FROM table_${t - 1} WHERE parent_id IS NOT NULL)\n` +
          `ORDER BY t.code\nLIMIT 100;`,
      );
    }
    if (hasTrigger(t)) {
      parts.push(
        `CREATE TRIGGER ${name}_archive AFTER UPDATE OF status ON ${name}\n` +
          `FOR EACH ROW WHEN NEW.status = 'archived'\n` +
          `BEGIN\n` +
          `  UPDATE ${name} SET created_at = datetime('now') WHERE id = NEW.id;\n` +
          `  DELETE FROM ${name} WHERE id = OLD.id AND NEW.status = 'deleted';\n` +
          `END;`,
      );
    }
  }
  return parts.join("\n\n") + "\n";
};

// Deterministic synthetic PostgreSQL schema (DIA-09): tables alternate between `public` and `app`,
// with column and table foreign keys (qualified and unqualified), a quoted table every 5th table,
// one index per table and a view every 3rd table.
const postgresqlColumnTypes = [
  "integer",
  "text",
  "bigint",
  "boolean",
  "numeric(10, 2)",
  "varchar(255)",
  "timestamp with time zone",
  "double precision",
] as const;
const postgresqlHasView = (t: number) => t % 3 === 0;
const postgresqlTable = (t: number) =>
  `${t % 2 === 0 ? "" : "app."}${t % 5 === 4 ? `"Table_${t}"` : `table_${t}`}`;

/** Statements emitted by `synthesizePostgresql`: CREATE SCHEMA, then a table, an index and an optional view each. */
const synthesizedPostgresqlStatements = (tables: number) => {
  let count = 1;
  for (let t = 0; t < tables; t++) {
    count += 2 + Number(postgresqlHasView(t));
  }
  return count;
};

/** The statements of table `t`, as `synthesizePostgresql` writes them. */
const postgresqlTableParts = (t: number): string[] => {
  const parts: string[] = [];
  const name = postgresqlTable(t);
  const columns = [
    "  id integer PRIMARY KEY",
    "  code text NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 32)",
    "  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived'))",
    "  created_at timestamp with time zone NOT NULL DEFAULT CURRENT_TIMESTAMP",
  ];
  for (let c = 0; c < 3 + (t % 4); c++) {
    const type = postgresqlColumnTypes[(t + c) % postgresqlColumnTypes.length]!;
    columns.push(`  attr_${c} ${type}${c % 2 === 0 ? " NOT NULL" : " DEFAULT NULL"}`);
  }
  const constraints: string[] = [];
  if (t > 0) {
    columns.push(`  parent_id integer REFERENCES ${postgresqlTable(t - 1)} (id) ON DELETE CASCADE`);
  }
  if (t > 1) {
    columns.push("  other_id integer", "  other_code text");
    constraints.push(
      `  CONSTRAINT fk_${t}_other FOREIGN KEY (other_id) REFERENCES ${postgresqlTable(Math.floor(t / 2))} (id) ON DELETE SET NULL`,
      "  UNIQUE (other_id, other_code)",
    );
  }
  parts.push(
    `-- Table ${t}\nCREATE TABLE ${name} (\n${[...columns, ...constraints].join(",\n")}\n);`,
    `CREATE ${t % 2 === 0 ? "UNIQUE " : ""}INDEX idx_${t}_code ON ${name} (code, created_at DESC);`,
  );
  if (postgresqlHasView(t)) {
    parts.push(
      `CREATE VIEW ${t % 2 === 0 ? "" : "app."}view_${t} (id, code, label) AS\n` +
        `SELECT t.id, t.code, CASE WHEN t.status = 'active' THEN 'on' ELSE 'off' END\n` +
        `FROM ${name} AS t\nWHERE t.code <> ''\nORDER BY t.code\nLIMIT 100;`,
    );
  }
  return parts;
};

const synthesizePostgresql = (tables: number) => {
  const parts = ["CREATE SCHEMA app;"];
  for (let t = 0; t < tables; t++) {
    parts.push(...postgresqlTableParts(t));
  }
  return parts.join("\n\n") + "\n";
};

// Deterministic synthetic MySQL schema (MSC-01): one database, qualified tables with foreign keys,
// one index per table and a view every third table. Only forms the MySQL dialect parses today are used.
const mysqlColumnTypes = [
  "INT",
  "BIGINT",
  "VARCHAR(255)",
  "DECIMAL(10, 2)",
  "DATETIME",
  "TEXT",
] as const;
const mysqlTable = (t: number) => `app.table_${t}`;
const mysqlHasView = (t: number) => t % 3 === 0;

/** Statements emitted by `synthesizeMysql`: CREATE DATABASE, then a table, an index and an optional view each. */
const synthesizedMysqlStatements = (tables: number) => {
  let count = 1;
  for (let t = 0; t < tables; t++) {
    count += 2 + Number(mysqlHasView(t));
  }
  return count;
};

/** The statements of table `t`, as `synthesizeMysql` writes them. */
const mysqlTableParts = (t: number): string[] => {
  const columns = [
    "  id INT PRIMARY KEY",
    "  code VARCHAR(255) NOT NULL",
    "  status VARCHAR(32) NOT NULL DEFAULT 'active'",
    "  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP",
  ];
  for (let c = 0; c < 3 + (t % 4); c++) {
    const type = mysqlColumnTypes[(t + c) % mysqlColumnTypes.length]!;
    columns.push(`  attr_${c} ${type}${c % 2 === 0 ? " NOT NULL" : ""}`);
  }
  const constraints: string[] = [];
  if (t > 0) {
    columns.push("  parent_id INT");
    constraints.push(
      `  INDEX idx_${t}_parent (parent_id)`,
      `  CONSTRAINT fk_${t}_parent FOREIGN KEY (parent_id) REFERENCES ${mysqlTable(t - 1)} (id) ON DELETE CASCADE`,
    );
  }
  const parts = [
    `-- Table ${t}\nCREATE TABLE ${mysqlTable(t)} (\n${[...columns, ...constraints].join(",\n")}\n);`,
    `CREATE ${t % 2 === 0 ? "UNIQUE " : ""}INDEX idx_${t}_code ON ${mysqlTable(t)} (code);`,
  ];
  if (mysqlHasView(t)) {
    parts.push(`CREATE VIEW app.view_${t} AS SELECT id, code FROM ${mysqlTable(t)} WHERE id > 0;`);
  }
  return parts;
};

const synthesizeMysql = (tables: number) => {
  const parts = ["CREATE DATABASE app;"];
  for (let t = 0; t < tables; t++) {
    parts.push(...mysqlTableParts(t));
  }
  return parts.join("\n\n") + "\n";
};

// Measurement helpers.
const parse = (source: string) => Effect.runSync(schema.decode(source));
const format = (statements: readonly Statement[]) => Effect.runSync(schema.encode(statements));
const lower = (statements: readonly Statement[]) =>
  Effect.runSync(Effect.result(toDatabaseSchema(statements)));

const quantile = (sorted: readonly number[], q: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;

/** The content hash recorded with every benchmark input, so later evaluation can pin it. */
const sha256 = (source: string) => createHash("sha256").update(source).digest("hex");

interface Row {
  bytes: number;
  document: string;
  medianMs: number;
  operation: string;
  p95Ms: number;
  statements: number;
}

const measure = (
  iterations: Iterations,
  document: string,
  operation: string,
  bytes: number,
  statements: number,
  run: () => unknown,
): Row => {
  for (let i = 0; i < iterations.warmup; i++) {
    run();
  }
  const samples: number[] = [];
  for (let r = 0; r < iterations.runs; r++) {
    const start = performance.now();
    run();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  process.stderr.write(`measured ${document}: ${operation}\n`);
  return {
    bytes,
    document,
    medianMs: quantile(samples, 0.5),
    operation,
    p95Ms: quantile(samples, 0.95),
    statements,
  };
};

const benchmark = (iterations: Iterations, document: string, source: string) => {
  const bytes = Buffer.byteLength(source);
  const statements = parse(source);
  const formatted = format(statements);
  if (format(parse(formatted)) !== formatted) {
    throw new Error(`${document}: formatting is not stable`);
  }
  if (lower(statements)._tag === "Failure") {
    throw new Error(`${document}: toDatabaseSchema failed`);
  }
  const count = statements.length;
  return [
    measure(iterations, document, "parse", bytes, count, () => parse(source)),
    measure(iterations, document, "format (encode)", bytes, count, () => format(statements)),
    measure(iterations, document, "toDatabaseSchema", bytes, count, () => lower(statements)),
    measure(iterations, document, "analyzeSchema (diagnostics + outline)", bytes, count, () => {
      // The VS Code extension computes diagnostics and Outline from this single call.
      if (languageService.analyze(source).diagnostics.length > 0) {
        throw new Error(`${document}: unexpected diagnostic`);
      }
    }),
  ];
};

const postgresqlParse = (source: string) => Effect.runSync(postgresql.parse(source));
const postgresqlFormat = (statements: readonly PostgresqlStatement[]) =>
  Effect.runSync(postgresql.format(statements));
const postgresqlLower = (statements: readonly PostgresqlStatement[]) =>
  Effect.runSync(Effect.result(postgresql.toDatabaseSchema(statements)));

/** The same operations and correctness checks as `benchmark`, through the PostgreSQL dialect record. */
const benchmarkPostgresql = (iterations: Iterations, document: string, source: string) => {
  const bytes = Buffer.byteLength(source);
  const statements = postgresqlParse(source);
  const formatted = postgresqlFormat(statements);
  if (postgresqlFormat(postgresqlParse(formatted)) !== formatted) {
    throw new Error(`${document}: formatting is not stable`);
  }
  if (postgresqlLower(statements)._tag === "Failure") {
    throw new Error(`${document}: toDatabaseSchema failed`);
  }
  const count = statements.length;
  return [
    measure(iterations, document, "parse", bytes, count, () => postgresqlParse(source)),
    measure(iterations, document, "format (encode)", bytes, count, () =>
      postgresqlFormat(statements),
    ),
    measure(iterations, document, "toDatabaseSchema", bytes, count, () =>
      postgresqlLower(statements),
    ),
    measure(iterations, document, "languageService.analyze", bytes, count, () => {
      if (postgresqlService.analyze(source).diagnostics.length > 0) {
        throw new Error(`${document}: unexpected diagnostic`);
      }
    }),
  ];
};

const mysqlParse = (source: string) => Effect.runSync(mysql.parse(source));
const mysqlLower = (statements: readonly MysqlStatement[]) =>
  Effect.runSync(Effect.result(mysql.toDatabaseSchema(statements)));

/** The MSC-01 operations and correctness check, through the MySQL dialect record. */
const benchmarkMysql = (iterations: Iterations, document: string, source: string) => {
  const bytes = Buffer.byteLength(source);
  const statements = mysqlParse(source);
  if (mysqlLower(statements)._tag === "Failure") {
    throw new Error(`${document}: toDatabaseSchema failed`);
  }
  const count = statements.length;
  return [
    measure(iterations, document, "parse", bytes, count, () => mysqlParse(source)),
    measure(iterations, document, "toDatabaseSchema", bytes, count, () => mysqlLower(statements)),
  ];
};

// Name completion (EA-03, EA-04, ADR 0025 Decision 6): one partial statement per site of Decision 5,
// completed alone and after the synthetic schema.
interface CompletionSite {
  expected: "column" | "table";
  /** An unqualified PostgreSQL table site, where tables of other schemas are candidates too. */
  qualify?: boolean;
  site: string;
  statement: string;
}

interface CompletionRow {
  alone: Row;
  dialect: string;
  site: CompletionSite;
  synthetic: Row;
}

const benchmarkCompletion = (
  service: LanguageService,
  dialect: string,
  schemaSource: string,
  schemaStatements: number,
  sites: readonly CompletionSite[],
): CompletionRow[] =>
  sites.map((site) => {
    const row = (document: string, source: string, statements: number) => {
      const label = `${dialect.toLowerCase()} completion, ${document}`;
      return measure(
        demoIterations,
        label,
        `complete: ${site.site}`,
        Buffer.byteLength(source),
        statements,
        () => {
          const completion = service.complete?.(source, source.length);
          if (completion?.expected !== site.expected) {
            throw new Error(`${label}: ${site.site} must expect a ${site.expected}`);
          }
          if ((completion.qualify ?? false) !== (site.qualify ?? false)) {
            throw new Error(`${label}: ${site.site} has the wrong qualify`);
          }
        },
      );
    };
    return {
      alone: row("statement alone", site.statement, 1),
      dialect,
      site,
      synthetic: row("after synthetic schema", schemaSource + site.statement, schemaStatements + 1),
    };
  });

/** `statement` up to and including the first `marker`, where the cursor is. */
const cutAfter = (statement: string, marker: string) => {
  const at = statement.indexOf(marker);
  if (at < 0) {
    throw new Error(`the synthetic table statement has no "${marker}"`);
  }
  return statement.slice(0, at + marker.length);
};

/** The SQLite sites, cut from the last table of a synthetic schema of at least 3 tables. */
const sqliteCompletionSites = (schemaSource: string, tables: number): CompletionSite[] => {
  const from = schemaSource.lastIndexOf("CREATE TABLE ");
  const table = schemaSource.slice(from, schemaSource.indexOf(";", from) + 1);
  const parent = `table_${tables - 2}`;
  return [
    { expected: "table", site: "REFERENCES table", statement: cutAfter(table, "REFERENCES ") },
    {
      expected: "column",
      site: "REFERENCES columns",
      statement: cutAfter(table, `REFERENCES ${parent}(`),
    },
    {
      expected: "column",
      site: "PRIMARY KEY/UNIQUE columns",
      statement: cutAfter(table, "UNIQUE ("),
    },
    {
      expected: "column",
      site: "FOREIGN KEY columns",
      statement: cutAfter(table, "FOREIGN KEY ("),
    },
    { expected: "table", site: "CREATE INDEX target", statement: "CREATE INDEX bench_idx ON " },
    {
      expected: "column",
      site: "CREATE INDEX columns",
      statement: `CREATE INDEX bench_idx ON table_${tables - 1} (`,
    },
  ];
};

/** The PostgreSQL sites, cut from the last table of a synthetic schema of at least 3 tables. */
const postgresqlCompletionSites = (schemaSource: string, tables: number): CompletionSite[] => {
  const from = schemaSource.lastIndexOf("CREATE TABLE ");
  const table = schemaSource.slice(from, schemaSource.indexOf(";", from) + 1);
  const parent = postgresqlTable(tables - 2);
  const target = postgresqlTable(tables - 1);
  return [
    {
      expected: "table",
      qualify: true,
      site: "REFERENCES table",
      statement: cutAfter(table, "REFERENCES "),
    },
    {
      expected: "column",
      site: "REFERENCES columns",
      statement: cutAfter(table, `REFERENCES ${parent} (`),
    },
    {
      expected: "column",
      site: "PRIMARY KEY/UNIQUE columns",
      statement: cutAfter(table, "UNIQUE ("),
    },
    {
      expected: "column",
      site: "CREATE TABLE FOREIGN KEY columns",
      statement: cutAfter(table, "FOREIGN KEY ("),
    },
    {
      expected: "column",
      site: "ALTER TABLE ADD FOREIGN KEY columns",
      statement: `ALTER TABLE ${target} ADD FOREIGN KEY (`,
    },
    {
      expected: "column",
      site: "ALTER TABLE ADD PRIMARY KEY columns",
      statement: `ALTER TABLE ${target} ADD PRIMARY KEY (`,
    },
    {
      expected: "table",
      qualify: true,
      site: "CREATE INDEX target",
      statement: "CREATE INDEX bench_idx ON ",
    },
    {
      expected: "column",
      site: "CREATE INDEX columns",
      statement: `CREATE INDEX bench_idx ON ${target} (`,
    },
    { expected: "table", qualify: true, site: "ALTER TABLE target", statement: "ALTER TABLE " },
    {
      expected: "column",
      site: "ALTER COLUMN",
      statement: `ALTER TABLE ${target} ALTER COLUMN `,
    },
  ];
};

// Every demo is SQLite except the `codegen-<dialect>` examples and the PostgreSQL adoption
// example, which SQLite cannot parse.
const demoFiles = globSync("apps/demo/examples/**/*.sql", {
  cwd: root,
  exclude: ["apps/demo/examples/codegen-*/**", "apps/demo/examples/postgresql-adoption/**"],
}).sort();
const synthetic = synthesize(tableCount);
const syntheticBytes = Buffer.byteLength(synthetic);
const syntheticStatements = synthesizedStatements(tableCount);
// A syntax error near the end exercises the language service's failing-diagnostics path.
const broken = synthetic + "CREATE TABLE broken (id INTEGER,, name TEXT);\n";

// PostgreSQL inputs (DIA-09): the package's valid schema fixtures, plus the synthetic PostgreSQL
// schema. The extension-host fixture does not qualify: its files reference other files and a
// missing table, so they do not lower one by one.
const postgresqlFixtureRoot = "libs/postgresql/tests/fixtures/schema/valid";
const postgresqlFiles = globSync(`${postgresqlFixtureRoot}/**/*.sql`, { cwd: root }).sort();
const postgresqlSynthetic = synthesizePostgresql(postgresqlTableCount);
const postgresqlSyntheticStatements = synthesizedPostgresqlStatements(postgresqlTableCount);
const postgresqlBroken = postgresqlSynthetic + "CREATE TABLE broken (id integer,, name text);\n";

// MySQL input (MSC-01): the synthetic schema uses the forms currently accepted by the dialect.
const mysqlSynthetic = synthesizeMysql(mysqlTableCount);
const mysqlSyntheticStatements = synthesizedMysqlStatements(mysqlTableCount);

const commit = (() => {
  try {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const sha = git("rev-parse", "--short", "HEAD");
    return git("status", "--porcelain") ? `${sha} (dirty)` : sha;
  } catch {
    return "unknown";
  }
})();
const cpu = cpus();
const synthLabel = `synthetic (${tableCount} tables)`;

console.log("# UncutSQL dialect baseline\n");
console.log(
  `- command: pnpm bench:dialects --runs ${demoIterations.runs} --warmup ${demoIterations.warmup}` +
    ` --tables ${tableCount} --synthetic-runs ${syntheticIterations.runs}` +
    ` --synthetic-warmup ${syntheticIterations.warmup} --mysql-tables ${mysqlTableCount}` +
    ` --postgresql-tables ${postgresqlTableCount}`,
);
console.log(`- commit: ${commit}`);
console.log(`- node: ${process.version}`);
console.log(`- os: ${platform()} ${release()} ${arch()}`);
console.log(`- cpu: ${cpu[0]?.model ?? "unknown"} (${cpu.length} logical cores)`);
console.log(
  `- iterations: demo ${demoIterations.warmup} warm-up + ${demoIterations.runs} samples; ` +
    `synthetic ${syntheticIterations.warmup} warm-up + ${syntheticIterations.runs} samples; one call per sample`,
);
console.log(
  `- synthetic schema: ${tableCount} tables, ${syntheticStatements} statements, ${syntheticBytes} bytes`,
);
console.log(
  `- PostgreSQL synthetic schema: ${postgresqlTableCount} tables, ${postgresqlSyntheticStatements} statements, ` +
    `${Buffer.byteLength(postgresqlSynthetic)} bytes; fixtures from ${postgresqlFixtureRoot}; demo iterations`,
);
console.log(
  `- MySQL synthetic schema: ${mysqlTableCount} tables, ${mysqlSyntheticStatements} statements, ` +
    `${Buffer.byteLength(mysqlSynthetic)} bytes; demo iterations`,
);
console.log("");

const rows: Row[] = [];
for (const file of demoFiles) {
  const source = readFileSync(resolve(root, file), "utf8");
  rows.push(...benchmark(demoIterations, relative("apps/demo/examples", file), source));
}
const syntheticRows = benchmark(syntheticIterations, synthLabel, synthetic);
if (syntheticRows[0]!.statements !== syntheticStatements) {
  throw new Error("synthetic statement count does not match the generator");
}
rows.push(...syntheticRows);
rows.push(
  measure(
    syntheticIterations,
    `${synthLabel} + trailing syntax error`,
    "analyzeSchema (diagnostics + outline)",
    Buffer.byteLength(broken),
    syntheticStatements + 1,
    () => {
      if (languageService.analyze(broken).diagnostics.length !== 1) {
        throw new Error("the broken synthetic document must produce one diagnostic");
      }
    },
  ),
);

// PostgreSQL rows use the demo iteration counts: the inputs are small enough.
for (const file of postgresqlFiles) {
  const source = readFileSync(resolve(root, file), "utf8");
  rows.push(
    ...benchmarkPostgresql(
      demoIterations,
      `postgresql: ${relative(postgresqlFixtureRoot, file)}`,
      source,
    ),
  );
}
const postgresqlLabel = `postgresql: synthetic (${postgresqlTableCount} tables)`;
const postgresqlRows = benchmarkPostgresql(demoIterations, postgresqlLabel, postgresqlSynthetic);
if (postgresqlRows[0]!.statements !== postgresqlSyntheticStatements) {
  throw new Error("PostgreSQL synthetic statement count does not match the generator");
}
const postgresqlAnalysis = postgresqlService.analyze(postgresqlSynthetic);
if (postgresqlAnalysis.references.length === 0 || postgresqlAnalysis.symbols.length === 0) {
  throw new Error("the PostgreSQL synthetic schema must produce symbols and references");
}
rows.push(...postgresqlRows);
rows.push(
  measure(
    demoIterations,
    `${postgresqlLabel} + trailing syntax error`,
    "languageService.analyze",
    Buffer.byteLength(postgresqlBroken),
    postgresqlSyntheticStatements + 1,
    () => {
      if (postgresqlService.analyze(postgresqlBroken).diagnostics.length !== 1) {
        throw new Error("the broken PostgreSQL synthetic document must produce one diagnostic");
      }
    },
  ),
);

// MySQL rows use the demo iteration counts and measure only the operations required by MSC-01.
const mysqlLabel = `mysql: synthetic (${mysqlTableCount} tables)`;
const mysqlRows = benchmarkMysql(demoIterations, mysqlLabel, mysqlSynthetic);
if (mysqlRows[0]!.statements !== mysqlSyntheticStatements) {
  throw new Error("MySQL synthetic statement count does not match the generator");
}
rows.push(...mysqlRows);

// The sites need a table with a table-level foreign key, which the third table is the first to have.
const completionTables = Math.max(tableCount, 3);
const completionSchema = synthesize(completionTables);
const postgresqlCompletionTables = Math.max(postgresqlTableCount, 3);
const postgresqlCompletionSchema = synthesizePostgresql(postgresqlCompletionTables);
const completionRows = [
  ...benchmarkCompletion(
    languageService,
    "SQLite",
    completionSchema,
    synthesizedStatements(completionTables),
    sqliteCompletionSites(completionSchema, completionTables),
  ),
  ...benchmarkCompletion(
    postgresqlService,
    "PostgreSQL",
    postgresqlCompletionSchema,
    synthesizedPostgresqlStatements(postgresqlCompletionTables),
    postgresqlCompletionSites(postgresqlCompletionSchema, postgresqlCompletionTables),
  ),
];

console.log(
  "| Document | Bytes | Stmts | Operation | Median ms | p95 ms | KB/s (median) | Stmts/s (median) |",
);
console.log("| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |");
for (const row of rows) {
  const seconds = row.medianMs / 1000;
  console.log(
    `| ${row.document} | ${row.bytes} | ${row.statements} | ${row.operation} | ` +
      `${row.medianMs.toFixed(3)} | ${row.p95Ms.toFixed(3)} | ` +
      `${(row.bytes / seconds / 1000).toFixed(1)} | ${(row.statements / seconds).toFixed(0)} |`,
  );
}

console.log(
  `\n## Completion\n\n\`languageService.complete(document, document.length)\`, ${demoIterations.warmup} warm-up + ` +
    `${demoIterations.runs} samples; synthetic documents are ${completionTables} SQLite or ` +
    `${postgresqlCompletionTables} PostgreSQL tables followed by the statement.\n`,
);
console.log(
  "| Dialect | Site | Expected | Alone median ms | Alone p95 ms | Synthetic median ms | Synthetic p95 ms | Ratio |",
);
console.log("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |");
for (const { alone, dialect, site, synthetic } of completionRows) {
  console.log(
    `| ${dialect} | ${site.site} | ${site.expected} | ${alone.medianMs.toFixed(3)} | ${alone.p95Ms.toFixed(3)} | ` +
      `${synthetic.medianMs.toFixed(3)} | ${synthetic.p95Ms.toFixed(3)} | ` +
      `${(synthetic.medianMs / alone.medianMs).toFixed(2)} |`,
  );
}

// Ordering (SLO-02, libs/postgresql/DEVELOPMENT.md): one document per synthetic PostgreSQL table, the
// schema statement with the first one, then a chain `chain_k INHERITS chain_{k-1}` listed in reverse
// order, so each child needs a later document.
interface OrderingDocument {
  name: string;
  source: string;
}

const orderingDocuments = (tables: number): OrderingDocument[] => {
  const documents: OrderingDocument[] = [];
  for (let t = 0; t < tables; t++) {
    const parts = postgresqlTableParts(t);
    if (t === 0) {
      parts.unshift("CREATE SCHEMA app;");
    }
    documents.push({ name: `table ${t}`, source: parts.join("\n\n") + "\n" });
  }
  const chain: OrderingDocument[] = [];
  for (let k = 0; k <= tables; k++) {
    const inherits = k === 0 ? "" : ` INHERITS (chain_${k - 1})`;
    chain.push({
      name: `chain_${k}`,
      source: `CREATE TABLE chain_${k} (column_${k} integer)${inherits};\n`,
    });
  }
  documents.push(...chain.reverse());
  return documents;
};

interface OrderingCase {
  documents: number;
  ordering: Row;
  parseSum: number;
  tables: number;
}

const benchmarkOrdering = (tables: number): OrderingCase => {
  const dependencies = postgresql.schemaDependencies;
  if (dependencies === undefined) {
    throw new Error("the PostgreSQL dialect must declare schemaDependencies");
  }
  const label = `postgresql: ordering (${tables} tables + ${tables} chain)`;
  const sources = orderingDocuments(tables);
  const statements = sources.map(({ source }) => postgresqlParse(source));
  const bytes = sources.reduce((sum, { source }) => sum + Buffer.byteLength(source), 0);
  const count = statements.reduce((sum, document) => sum + document.length, 0);

  const sorted = orderSchemaDocuments(postgresql, statements);
  if (Result.isFailure(sorted)) {
    throw new Error(`${label}: ${sorted.failure.message}`);
  }
  const position = (name: string) =>
    sorted.success.indexOf(sources.findIndex((document) => document.name === name));
  for (let k = 1; k <= tables; k++) {
    if (position(`chain_${k}`) <= position(`chain_${k - 1}`)) {
      throw new Error(`${label}: chain_${k} must load after chain_${k - 1}`);
    }
  }

  const ordering = measure(
    demoIterations,
    label,
    "schemaDependencies + orderSchemaDocuments",
    bytes,
    count,
    () => {
      for (const document of statements) {
        dependencies(document);
      }
      orderSchemaDocuments(postgresql, statements);
    },
  );
  const parseSum = sources.reduce((sum, { name, source }, index) => {
    const row = measure(
      demoIterations,
      label,
      `parse ${name}`,
      Buffer.byteLength(source),
      statements[index]!.length,
      () => postgresqlParse(source),
    );
    return sum + row.medianMs;
  }, 0);
  return { documents: sources.length, ordering, parseSum, tables };
};

const orderingCases = [postgresqlTableCount, postgresqlTableCount * 10].map(benchmarkOrdering);
console.log(
  `\n## Ordering\n\n\`schemaDependencies\` on every document plus \`orderSchemaDocuments\`, against the ` +
    `\`parse\` medians of the same documents; the 10·N row is ten times the tables and the chain.\n`,
);
console.log(
  "| Tables | Documents | Ordering median ms | Ordering p95 ms | Sum of parse medians ms | Ordering / parse % | Ordering vs N |",
);
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
const orderingBase = orderingCases[0]!.ordering.medianMs;
for (const { documents, ordering, parseSum, tables } of orderingCases) {
  console.log(
    `| ${tables} | ${documents} | ${ordering.medianMs.toFixed(3)} | ${ordering.p95Ms.toFixed(3)} | ` +
      `${parseSum.toFixed(3)} | ${((ordering.medianMs / parseSum) * 100).toFixed(2)} | ` +
      `${(ordering.medianMs / orderingBase).toFixed(2)} |`,
  );
}

// MySQL analyze rows (MYF-01 amendment, MYF-02): `languageService.analyze` from the pushed bounded
// analyzer, imported through the package exports — `@uncutsql/mysql/language-service`, preflighted
// above as identical to the root `@uncutsql/mysql` `languageService` with methods exactly
// `analyze` and `complete`. That preflight only loads the modules and asserts the contract; it
// calls neither method. Every `analyze` call, the row execution and this output run only after
// every legacy measurement — no `analyze` or `complete` call occurs before the historical
// completion and ordering measurements. The named fixtures are explicit — no recursive glob —
// and each row pins the input's bytes, statement count and expected parse/replay diagnostic
// behavior, so a later analyzer or fixture change fails loudly instead of silently measuring a
// different method. Every row uses the command's iteration controls (documented default: five
// warm-ups plus 30 samples) and records median and p95. The deterministic synthetic input is
// synthesizeMysql(--mysql-tables), which is synthesizeMysql(25) at the documented default. The
// parent records the baseline numbers on a quiescent machine, so this script makes no performance
// claim.
interface MysqlAnalyzeInput {
  /** Expected input size in bytes, pinning the fixture content. */
  readonly bytes: number;
  /** Expected analyze diagnostics: none for clean documents, one parse diagnostic when rejected. */
  readonly diagnostics: number;
  /** Whether the document parses, so the analysis carries an AST. */
  readonly parses: boolean;
  /** The fixture path from the repository root. */
  readonly path: string;
  /** Expected statements: the parsed count, or the one refused statement when parsing fails. */
  readonly statements: number;
}

const mysqlFixtureRoot = "libs/mysql/tests/fixtures";

// Pinned independently by libs/mysql/tests/language-service-analyze-inputs.test.ts in the pure
// suite; update both tables together.
const mysqlAnalyzeInputs: readonly MysqlAnalyzeInput[] = [
  {
    bytes: 414,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/foreign-keys.sql",
    statements: 2,
  },
  {
    bytes: 258,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/qualified-names.sql",
    statements: 3,
  },
  {
    bytes: 628,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/indexes.sql",
    statements: 4,
  },
  {
    bytes: 244,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/checks.sql",
    statements: 1,
  },
  {
    bytes: 589,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/defaults.sql",
    statements: 1,
  },
  {
    bytes: 212,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/generated.sql",
    statements: 1,
  },
  {
    bytes: 1352,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/schema/valid/views.sql",
    statements: 8,
  },
  {
    bytes: 327,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/equivalence/column-actions.a.sql",
    statements: 4,
  },
  {
    bytes: 724,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/equivalence/key-actions.a.sql",
    statements: 10,
  },
  {
    bytes: 54,
    diagnostics: 0,
    parses: true,
    path: "libs/mysql/tests/fixtures/equivalence/rename-table.a.sql",
    statements: 2,
  },
  {
    bytes: 25,
    diagnostics: 1,
    parses: false,
    path: "libs/mysql/tests/fixtures/schema/rejected/invalid/trailing-comma.sql",
    statements: 1,
  },
];

const benchmarkMysqlAnalyze = (input: MysqlAnalyzeInput): Row => {
  const document = `mysql: ${relative(mysqlFixtureRoot, input.path)}`;
  const source = readFileSync(resolve(root, input.path), "utf8");
  const bytes = Buffer.byteLength(source);
  if (bytes !== input.bytes) {
    throw new Error(`${document}: expected ${input.bytes} bytes, found ${bytes}`);
  }
  // Totality and the expected parse/replay diagnostic behavior, asserted before timing and inside
  // every sample. The AST presence distinguishes a parse failure (no AST) from a replay failure
  // (AST present), without pinning diagnostic message text.
  const check = () => {
    const analysis = mysqlService.analyze(source);
    if (analysis.diagnostics.length !== input.diagnostics) {
      throw new Error(
        `${document}: expected ${input.diagnostics} diagnostics, found ${analysis.diagnostics.length}`,
      );
    }
    if ((analysis.ast !== undefined) !== input.parses) {
      throw new Error(`${document}: the AST presence changed`);
    }
  };
  check();
  if (input.parses) {
    const statements = mysqlParse(source).length;
    if (statements !== input.statements) {
      throw new Error(`${document}: expected ${input.statements} statements, found ${statements}`);
    }
  }
  return measure(
    demoIterations,
    document,
    "languageService.analyze",
    bytes,
    input.statements,
    check,
  );
};

// Execution: only here, after every legacy measurement, do any analyze preflight, warm-up or
// sample calls run. The rows collect into their own array, leaving the historical main table
// untouched.
const mysqlAnalyzeRows: Row[] = [];
for (const input of mysqlAnalyzeInputs) {
  mysqlAnalyzeRows.push(benchmarkMysqlAnalyze(input));
}

// The deterministic synthetic analyze row: same input as the MySQL parse/toDatabaseSchema rows —
// synthesizeMysql(--mysql-tables), which is synthesizeMysql(25) at the documented default.
const checkMysqlAnalyzeSynthetic = () => {
  const analysis = mysqlService.analyze(mysqlSynthetic);
  if (analysis.diagnostics.length !== 0 || analysis.ast === undefined) {
    throw new Error(`${mysqlLabel}: the synthetic schema must analyze cleanly with an AST`);
  }
};
if (mysqlParse(mysqlSynthetic).length !== mysqlSyntheticStatements) {
  throw new Error(`${mysqlLabel}: statement count does not match the generator`);
}
// The documented default input is pinned — synthesizeMysql(25) is exactly 13,239 bytes and 60
// statements — so any generator drift fails loudly instead of silently measuring a different
// method. Other --mysql-tables counts are not pinned.
if (mysqlTableCount === 25) {
  const bytes = Buffer.byteLength(mysqlSynthetic);
  if (bytes !== 13239 || mysqlSyntheticStatements !== 60) {
    throw new Error(
      `${mysqlLabel}: the documented default synthesizeMysql(25) must be 13,239 bytes and 60 statements, found ${bytes} bytes and ${mysqlSyntheticStatements} statements`,
    );
  }
}
checkMysqlAnalyzeSynthetic();
mysqlAnalyzeRows.push(
  measure(
    demoIterations,
    mysqlLabel,
    "languageService.analyze",
    Buffer.byteLength(mysqlSynthetic),
    mysqlSyntheticStatements,
    checkMysqlAnalyzeSynthetic,
  ),
);

// The separate analyze output section, printed only after the legacy Ordering section.
console.log(
  `\n## MySQL analyze (MYF-01 amendment, MYF-02)\n\n` +
    `\`languageService.analyze\` imported through the package exports ` +
    `\`@uncutsql/mysql/language-service\` (preflighted identical to the root \`@uncutsql/mysql\` ` +
    `\`languageService\`; methods exactly \`analyze\` and \`complete\`); ` +
    `${mysqlAnalyzeInputs.length} explicit named fixtures (no recursive glob) plus ` +
    `the deterministic synthetic schema (synthesizeMysql(${mysqlTableCount}) at --mysql-tables ` +
    `${mysqlTableCount}; current input ${Buffer.byteLength(mysqlSynthetic)} bytes, ` +
    `${mysqlSyntheticStatements} statements, sha256 ${sha256(mysqlSynthetic)} — the documented ` +
    `default 25 is pinned separately at 13,239 bytes and 60 statements); ` +
    `${demoIterations.warmup} warm-up + ${demoIterations.runs} samples per ` +
    `row, median and p95; baseline d912d9a7 is recorded in docs/dialects-baseline.md and ` +
    `libs/mysql/DEVELOPMENT.md.\n`,
);
console.log(
  "| Document | Bytes | Stmts | Operation | Median ms | p95 ms | KB/s (median) | Stmts/s (median) |",
);
console.log("| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |");
for (const row of mysqlAnalyzeRows) {
  const seconds = row.medianMs / 1000;
  console.log(
    `| ${row.document} | ${row.bytes} | ${row.statements} | ${row.operation} | ` +
      `${row.medianMs.toFixed(3)} | ${row.p95Ms.toFixed(3)} | ` +
      `${(row.bytes / seconds / 1000).toFixed(1)} | ${(row.statements / seconds).toFixed(0)} |`,
  );
}

// MySQL completion rows (MYF-02 benchmark): executed and printed only after the MySQL analyze
// block above — no `analyze` or `complete` call and no completion-input generation occurs before
// the historical SQLite, PostgreSQL, ordering and analyze measurements. The
// completion input is a SEPARATE deterministic schema, synthesizeMysqlCompletion, never the
// analyze synthetic: its last table carries clean table-level PRIMARY KEY, UNIQUE and FOREIGN KEY
// lists — two foreign keys, one with an unqualified parent and one with a written `app.`
// qualifier, each with two local and two referenced columns — that every CREATE TABLE site
// partial is cut from. CREATE INDEX and ALTER sites are one-line statements (ADR 0025 Decision 6).
// Every document uses the command's iteration controls (documented default: five warm-ups plus 30
// samples) through benchmarkCompletion, and every call checks the expected kind and qualify.
// Excluded positions — expression and CHECK bodies, view FROM, functional index terms, new
// declaration names, ADD INDEX, AFTER and DROP COLUMN columns, renames, external tables — are
// negative correctness controls below, never timing rows.

/** The statements of table `t` of the completion-only schema, as `synthesizeMysqlCompletion` writes them. */
const mysqlCompletionTableParts = (t: number, tables: number): string[] => {
  const columns = [
    "  id INT NOT NULL",
    "  code VARCHAR(255) NOT NULL",
    "  status VARCHAR(32) NOT NULL",
    "  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP",
  ];
  for (let c = 0; c < 2 + (t % 3); c++) {
    columns.push(`  attr_${c} ${mysqlColumnTypes[(t + c) % mysqlColumnTypes.length]}`);
  }
  columns.push("  parent_id INT", "  other_id INT");
  if (t < tables - 1) {
    return [
      `-- Table ${t}\nCREATE TABLE ${mysqlTable(t)} (\n${columns.join(",\n")}\n);`,
      `CREATE INDEX idx_${t}_code ON ${mysqlTable(t)} (code);`,
    ];
  }
  // The last table carries the clean lists: a two-column PRIMARY KEY and UNIQUE, and two foreign
  // keys — an unqualified parent and a written `app.` qualifier — each with two local and two
  // referenced columns, so first and post-comma partials cut cleanly at every list.
  const constraints = [
    "  PRIMARY KEY (id, code)",
    `  UNIQUE KEY uq_${t} (code, status)`,
    `  CONSTRAINT fk_${t}_parent FOREIGN KEY (parent_id, other_id) REFERENCES table_${t - 1} (id, code)`,
    `  CONSTRAINT fk_${t}_other FOREIGN KEY (other_id, parent_id) REFERENCES app.table_${t - 2} (id, code)`,
  ];
  return [
    `-- Table ${t}\nCREATE TABLE ${mysqlTable(t)} (\n${[...columns, ...constraints].join(",\n")}\n);`,
  ];
};

/** Statements emitted by `synthesizeMysqlCompletion`: CREATE DATABASE, then a table and an index each, the last table alone. */
const synthesizedMysqlCompletionStatements = (tables: number) => {
  let count = 1;
  for (let t = 0; t < tables; t++) {
    count += t === tables - 1 ? 1 : 2;
  }
  return count;
};

const synthesizeMysqlCompletion = (tables: number) => {
  const parts = ["CREATE DATABASE app;"];
  for (let t = 0; t < tables; t++) {
    parts.push(...mysqlCompletionTableParts(t, tables));
  }
  return parts.join("\n\n") + "\n";
};

/**
 * The MySQL completion sites (MYF-02): CREATE TABLE partials cut from the last completion-only
 * table, and one-line CREATE INDEX and ALTER statements. Table sites written without a qualifier
 * set `qualify`; column sites and written-qualifier table sites do not.
 */
const mysqlCompletionSites = (schemaSource: string, tables: number): CompletionSite[] => {
  const from = schemaSource.lastIndexOf("CREATE TABLE ");
  const table = schemaSource.slice(from, schemaSource.indexOf(";", from) + 1);
  const t = tables - 1;
  const target = mysqlTable(t);
  const parent = `table_${t - 1}`;
  const qualifiedParent = `app.${parent}`;
  const grand = `app.table_${t - 2}`;
  return [
    // CREATE TABLE local key lists, first and post-comma.
    {
      expected: "column",
      site: "create-table primary-key local first",
      statement: cutAfter(table, "PRIMARY KEY ("),
    },
    {
      expected: "column",
      site: "create-table primary-key local post-comma",
      statement: cutAfter(table, "PRIMARY KEY (id, "),
    },
    {
      expected: "column",
      site: "create-table unique local first",
      statement: cutAfter(table, `UNIQUE KEY uq_${t} (`),
    },
    {
      expected: "column",
      site: "create-table unique local post-comma",
      statement: cutAfter(table, `UNIQUE KEY uq_${t} (code, `),
    },
    {
      expected: "column",
      site: "create-table foreign-key local first",
      statement: cutAfter(table, `CONSTRAINT fk_${t}_parent FOREIGN KEY (`),
    },
    {
      expected: "column",
      site: "create-table foreign-key local post-comma",
      statement: cutAfter(table, "FOREIGN KEY (parent_id, "),
    },
    // CREATE TABLE foreign-key parent: unqualified (qualify) and a written `app.` qualifier.
    {
      expected: "table",
      qualify: true,
      site: "create-table foreign-key parent unqualified",
      statement: cutAfter(table, "REFERENCES "),
    },
    {
      expected: "table",
      site: "create-table foreign-key parent written app.",
      statement: cutAfter(table, "REFERENCES app."),
    },
    // CREATE TABLE referenced columns: unqualified and qualified parent, first and post-comma.
    {
      expected: "column",
      site: "create-table foreign-key referenced unqualified first",
      statement: cutAfter(table, `REFERENCES ${parent} (`),
    },
    {
      expected: "column",
      site: "create-table foreign-key referenced unqualified post-comma",
      statement: cutAfter(table, `REFERENCES ${parent} (id, `),
    },
    {
      expected: "column",
      site: "create-table foreign-key referenced qualified first",
      statement: cutAfter(table, `REFERENCES ${grand} (`),
    },
    {
      expected: "column",
      site: "create-table foreign-key referenced qualified post-comma",
      statement: cutAfter(table, `REFERENCES ${grand} (id, `),
    },
    // CREATE INDEX target: unqualified (qualify) and a written `app.` qualifier.
    {
      expected: "table",
      qualify: true,
      site: "create-index target unqualified",
      statement: "CREATE INDEX bench_idx ON ",
    },
    {
      expected: "table",
      site: "create-index target written app.",
      statement: "CREATE INDEX bench_idx ON app.",
    },
    // CREATE INDEX bare terms, plain and UNIQUE, first and post-comma. The written target must
    // resolve to a relation the completion schema declares — `app.table_${t}` — or the synthetic
    // row completes against an undeclared connection-database name and offers zero candidates.
    {
      expected: "column",
      site: "create-index terms plain first",
      statement: `CREATE INDEX bench_idx ON ${target} (`,
    },
    {
      expected: "column",
      site: "create-index terms plain post-comma",
      statement: `CREATE INDEX bench_idx ON ${target} (id, `,
    },
    {
      expected: "column",
      site: "create-index terms unique first",
      statement: `CREATE UNIQUE INDEX bench_uq ON ${target} (`,
    },
    {
      expected: "column",
      site: "create-index terms unique post-comma",
      statement: `CREATE UNIQUE INDEX bench_uq ON ${target} (code, `,
    },
    // The qualified-target control: bare terms on a second declared relation, the foreign-key
    // parent, so the control stays distinct from the four rows above and proves the term scope
    // follows the written qualified target.
    {
      expected: "column",
      site: "create-index terms qualified-target control",
      statement: `CREATE INDEX bench_idx ON ${qualifiedParent} (`,
    },
    // ALTER TABLE ADD PRIMARY KEY local columns, first and post-comma.
    {
      expected: "column",
      site: "alter add-primary-key local first",
      statement: `ALTER TABLE ${target} ADD PRIMARY KEY (`,
    },
    {
      expected: "column",
      site: "alter add-primary-key local post-comma",
      statement: `ALTER TABLE ${target} ADD PRIMARY KEY (id, `,
    },
    // ALTER TABLE ADD FOREIGN KEY local columns, first and post-comma.
    {
      expected: "column",
      site: "alter add-foreign-key local first",
      statement: `ALTER TABLE ${target} ADD FOREIGN KEY (`,
    },
    {
      expected: "column",
      site: "alter add-foreign-key local post-comma",
      statement: `ALTER TABLE ${target} ADD FOREIGN KEY (parent_id, `,
    },
    // ALTER TABLE ADD FOREIGN KEY parent: unqualified (qualify) and a written `app.` qualifier.
    {
      expected: "table",
      qualify: true,
      site: "alter add-foreign-key parent unqualified",
      statement: `ALTER TABLE ${target} ADD FOREIGN KEY (parent_id) REFERENCES `,
    },
    {
      expected: "table",
      site: "alter add-foreign-key parent written app.",
      statement: `ALTER TABLE ${target} ADD FOREIGN KEY (parent_id) REFERENCES app.`,
    },
    // ALTER TABLE ADD FOREIGN KEY referenced columns: unqualified and qualified parent, first and post-comma.
    {
      expected: "column",
      site: "alter add-foreign-key referenced unqualified first",
      statement: `ALTER TABLE ${target} ADD FOREIGN KEY (parent_id) REFERENCES ${parent} (`,
    },
    {
      expected: "column",
      site: "alter add-foreign-key referenced unqualified post-comma",
      statement: `ALTER TABLE ${target} ADD FOREIGN KEY (parent_id) REFERENCES ${parent} (id, `,
    },
    {
      expected: "column",
      site: "alter add-foreign-key referenced qualified first",
      statement: `ALTER TABLE ${target} ADD FOREIGN KEY (parent_id) REFERENCES ${grand} (`,
    },
    {
      expected: "column",
      site: "alter add-foreign-key referenced qualified post-comma",
      statement: `ALTER TABLE ${target} ADD FOREIGN KEY (parent_id) REFERENCES ${grand} (id, `,
    },
    // ALTER TABLE target, unqualified (qualify) and written `app.`, and the ALTER COLUMN column.
    {
      expected: "table",
      qualify: true,
      site: "alter target unqualified",
      statement: "ALTER TABLE ",
    },
    { expected: "table", site: "alter target written app.", statement: "ALTER TABLE app." },
    {
      expected: "column",
      site: "alter column",
      statement: `ALTER TABLE ${target} ALTER COLUMN `,
    },
  ];
};

/**
 * Negative correctness controls (never timing rows): excluded positions must give no completion,
 * alone and after the schema, and each `repair` must parse — otherwise the refusal would be an
 * unparseable probe rather than the missing site. New-declaration-name and trigger controls are
 * not representable here: the replacement probe cannot supply a column type after the cursor and
 * the grammar parses no CREATE TRIGGER yet, so those stay in the pure test suite.
 */
const mysqlCompletionNegativeControls = (
  tables: number,
): readonly { partial: string; repair: string; site: string }[] => {
  const t = tables - 1;
  const target = mysqlTable(t);
  return [
    {
      partial: `CREATE TABLE ${target} (id INT, code INT, INDEX bench_idx (`,
      repair: `CREATE TABLE ${target} (id INT, code INT, INDEX bench_idx (uncutsql_completion));`,
      site: "inline plain INDEX element list",
    },
    {
      partial: `ALTER TABLE ${target} ADD INDEX bench_idx (`,
      repair: `ALTER TABLE ${target} ADD INDEX bench_idx (uncutsql_completion);`,
      site: "alter add-index local list",
    },
    {
      partial: "CREATE VIEW bench_view AS SELECT id FROM ",
      repair: "CREATE VIEW bench_view AS SELECT id FROM uncutsql_completion;",
      site: "view FROM",
    },
    {
      partial: `CREATE INDEX bench_idx ON ${target} (code, (`,
      repair: `CREATE INDEX bench_idx ON ${target} (code, (uncutsql_completion));`,
      site: "functional index term",
    },
    {
      partial: `ALTER TABLE ${target} ADD COLUMN bench_col INT AFTER `,
      repair: `ALTER TABLE ${target} ADD COLUMN bench_col INT AFTER uncutsql_completion;`,
      site: "alter add-column AFTER",
    },
    {
      partial: "DROP TABLE ",
      repair: "DROP TABLE uncutsql_completion;",
      site: "drop target",
    },
    {
      partial: "CREATE TABLE bench_check (id INT CHECK (",
      repair: "CREATE TABLE bench_check (id INT CHECK (uncutsql_completion));",
      site: "check expression body",
    },
    {
      partial: `RENAME TABLE ${target} TO `,
      repair: `RENAME TABLE ${target} TO uncutsql_completion;`,
      site: "rename destination",
    },
    {
      partial: `ALTER TABLE ${target} DROP COLUMN `,
      repair: `ALTER TABLE ${target} DROP COLUMN uncutsql_completion;`,
      site: "alter drop-column",
    },
  ];
};

// Execution: only here, after the analyze block, do the completion `analyze`/`complete` calls —
// preflight checks, warm-ups and samples — run. The rows collect into their own array, leaving
// every historical section untouched.
const mysqlCompletionTables = Math.max(mysqlTableCount, 3);
const mysqlCompletionSchema = synthesizeMysqlCompletion(mysqlCompletionTables);
const mysqlCompletionStatements = synthesizedMysqlCompletionStatements(mysqlCompletionTables);
const mysqlCompletionLabel = `mysql: completion synthetic (${mysqlCompletionTables} tables)`;

// Correctness preflight, before any timing: the schema parses to the generator's statement count
// and analyzes cleanly, so every site is measured against the declarations a consumer would see.
if (mysqlParse(mysqlCompletionSchema).length !== mysqlCompletionStatements) {
  throw new Error(`${mysqlCompletionLabel}: statement count does not match the generator`);
}
const mysqlCompletionAnalysis = mysqlService.analyze(mysqlCompletionSchema);
if (mysqlCompletionAnalysis.diagnostics.length !== 0 || mysqlCompletionAnalysis.ast === undefined) {
  throw new Error(
    `${mysqlCompletionLabel}: the completion schema must analyze cleanly with an AST`,
  );
}

// Negative correctness controls: excluded positions give no completion, alone and after the
// schema, and each repair parses — the refusal is the missing site, not an unparseable probe.
for (const { partial, repair, site } of mysqlCompletionNegativeControls(mysqlCompletionTables)) {
  if (mysqlService.complete(partial, partial.length) !== undefined) {
    throw new Error(`${site}: the excluded position must give no completion alone`);
  }
  const synthetic = mysqlCompletionSchema + partial;
  if (mysqlService.complete(synthetic, synthetic.length) !== undefined) {
    throw new Error(`${site}: the excluded position must give no completion after the schema`);
  }
  if (mysqlService.analyze(repair).ast === undefined) {
    throw new Error(`${site}: the control repair must parse, or the refusal is vacuous`);
  }
}
// An external table is never offered: the foreign-key parent site still completes, but no
// declaration of the external name is visible while managed tables are.
{
  const external =
    "DECLARE EXTERNAL TABLE app.ext (id INT); " +
    "CREATE TABLE app.table_99 (parent_id INT, FOREIGN KEY (parent_id) REFERENCES ";
  const completion = mysqlService.complete(external, external.length);
  if (completion?.expected !== "table") {
    throw new Error("the external control must still complete the foreign-key parent site");
  }
  const texts = (completion.declarations ?? []).map((declaration) => declaration.text);
  if (texts.includes("ext") || !texts.includes("table_99")) {
    throw new Error(
      `the external control must hide app.ext and keep managed tables, found: ${texts.join(", ")}`,
    );
  }
}

const mysqlSites = mysqlCompletionSites(mysqlCompletionSchema, mysqlCompletionTables);

// Candidate preflight (non-timed, outside benchmarkCompletion and its measured callback): every
// synthetic site row must complete with its expected kind and qualify AND offer nonempty intended
// candidates, read with core completionCandidates from the completion's own declarations plus the
// schema analysis — the shape the extension reads. A row whose written target resolves to no
// declared relation offers zero candidates and fails here with its site identity and count, so a
// vacuous timing row is never measured silently.
for (const site of mysqlSites) {
  const source = mysqlCompletionSchema + site.statement;
  const completion = mysqlService.complete(source, source.length);
  const qualify = site.qualify ?? false;
  if (
    completion === undefined ||
    completion.expected !== site.expected ||
    (completion.qualify ?? false) !== qualify
  ) {
    throw new Error(
      `${site.site}: expected a ${site.expected} completion with qualify ${qualify}, found ` +
        (completion === undefined
          ? "no completion"
          : `${completion.expected} with qualify ${completion.qualify ?? false}`),
    );
  }
  const candidates = completionCandidates(completion, [
    { declarations: completion.declarations ?? [] },
    mysqlCompletionAnalysis,
  ]);
  if (candidates.length === 0) {
    throw new Error(
      `${site.site}: the synthetic row offers ${candidates.length} candidates — a vacuous timing row`,
    );
  }
}

const mysqlCompletionRows = benchmarkCompletion(
  mysqlService,
  "MySQL",
  mysqlCompletionSchema,
  mysqlCompletionStatements,
  mysqlSites,
);

// The separate completion output section: a rounded Markdown table (evidence only) and a
// machine-readable JSON block with the raw unrounded values, the site identities, the input
// records and the evaluation thresholds — sufficient for the later external pass/fail evaluation,
// with no averaging across sites and no rounding before the verdict.
console.log(
  `\n## MySQL completion (MYF-02)\n\n` +
    `\`languageService.complete(document, document.length)\` through the package exports, at every ` +
    `approved MySQL site: CREATE TABLE partials cut from the last table of the separate ` +
    `deterministic completion schema (synthesizeMysqlCompletion(${mysqlCompletionTables}) at ` +
    `--mysql-tables ${mysqlTableCount}; current input ` +
    `${Buffer.byteLength(mysqlCompletionSchema)} bytes, ` +
    `${mysqlCompletionStatements} statements, sha256 ${sha256(mysqlCompletionSchema)}), and ` +
    `one-line CREATE INDEX and ALTER statements; ${demoIterations.warmup} warm-up + ` +
    `${demoIterations.runs} samples per document, every call checking the expected kind and ` +
    `qualify. Excluded positions are negative correctness controls, not timing rows.\n`,
);
console.log(
  "| Site | Expected | Qualify | Alone median ms | Alone p95 ms | Synthetic median ms | Synthetic p95 ms | Ratio |",
);
console.log("| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |");
for (const { alone, site, synthetic } of mysqlCompletionRows) {
  console.log(
    `| ${site.site} | ${site.expected} | ${site.qualify ?? false} | ${alone.medianMs.toFixed(3)} | ${alone.p95Ms.toFixed(3)} | ` +
      `${synthetic.medianMs.toFixed(3)} | ${synthetic.p95Ms.toFixed(3)} | ` +
      `${(synthetic.medianMs / alone.medianMs).toFixed(2)} |`,
  );
}
console.log(
  "\nRaw unrounded rows, input records and evaluation thresholds (machine-readable; the rounded" +
    " table above is evidence only, never pass/fail input):\n```json",
);
console.log(
  JSON.stringify(
    {
      analyzeRows: mysqlAnalyzeRows.map((row) => ({
        bytes: row.bytes,
        document: row.document,
        medianMs: row.medianMs,
        operation: row.operation,
        p95Ms: row.p95Ms,
        statements: row.statements,
      })),
      command:
        `node scripts/bench/dialect-baseline.ts --runs ${demoIterations.runs} --warmup ${demoIterations.warmup}` +
        ` --tables ${tableCount} --synthetic-runs ${syntheticIterations.runs}` +
        ` --synthetic-warmup ${syntheticIterations.warmup} --mysql-tables ${mysqlTableCount}` +
        ` --postgresql-tables ${postgresqlTableCount}`,
      commit,
      completionRows: mysqlCompletionRows.map(({ alone, site, synthetic }) => ({
        alone: {
          bytes: alone.bytes,
          medianMs: alone.medianMs,
          p95Ms: alone.p95Ms,
          statements: alone.statements,
        },
        expected: site.expected,
        qualify: site.qualify ?? false,
        site: site.site,
        synthetic: {
          bytes: synthetic.bytes,
          medianMs: synthetic.medianMs,
          p95Ms: synthetic.p95Ms,
          statements: synthetic.statements,
        },
        syntheticOverAloneMedian: synthetic.medianMs / alone.medianMs,
      })),
      cpu: `${cpu[0]?.model ?? "unknown"} (${cpu.length} logical cores)`,
      iterations: { runs: demoIterations.runs, warmup: demoIterations.warmup },
      node: process.version,
      os: `${platform()} ${release()} ${arch()}`,
      schemas: {
        analyze: {
          bytes: Buffer.byteLength(mysqlSynthetic),
          generator: `synthesizeMysql(${mysqlTableCount})`,
          sha256: sha256(mysqlSynthetic),
          statements: mysqlSyntheticStatements,
        },
        completion: {
          bytes: Buffer.byteLength(mysqlCompletionSchema),
          generator: `synthesizeMysqlCompletion(${mysqlCompletionTables})`,
          sha256: sha256(mysqlCompletionSchema),
          statements: mysqlCompletionStatements,
        },
      },
      thresholds: {
        aloneMedianMs: 30,
        aloneP95Ms: 60,
        syntheticMedianMs: 30,
        syntheticOverAloneMedianRatio: 1.5,
        syntheticP95Ms: 60,
      },
    },
    null,
    2,
  ),
);
console.log("```");
