// Parser, formatter and language-service baseline for the dialect roadmap (DIA-01).
// Run with `pnpm bench:dialects [--runs N] [--warmup N] [--tables N]`.
// Results are recorded in docs/dialects-baseline.md; keep the method stable so numbers stay comparable.
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { arch, cpus, platform, release } from "node:os";
import { relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

import { Effect, Result } from "effect";

import { orderSchemaDocuments } from "../../libs/core/src/index.ts";
import type { LanguageService } from "../../libs/core/src/language-service.ts";
import { dialect as mysql } from "../../libs/mysql/src/index.ts";
import type { Statement as MysqlStatement } from "../../libs/mysql/src/index.ts";
import { languageService as mysqlService } from "../../libs/mysql/src/language-service.ts";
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
// analyzer, imported directly from src/language-service.ts (no package export). This entire block —
// inputs, execution and output — runs and prints only after every legacy measurement, so no analyze
// preflight, warm-up or sample runs before the historical completion and ordering measurements and
// their JIT/GC/thermal context is untouched. The named fixtures are explicit — no recursive glob —
// and each row pins the input's bytes, statement count and expected parse/replay diagnostic
// behavior, so a later analyzer or fixture change fails loudly instead of silently measuring a
// different method. Every row uses the command's iteration controls (documented default: five
// warm-ups plus 30 samples) and records median and p95. The deterministic synthetic input is
// synthesizeMysql(25) at the documented default --mysql-tables. No completion rows yet; the parent
// records the baseline numbers on a quiescent machine, so this slice makes no performance claim.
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

// The deterministic synthetic analyze row: same input as the MySQL parse/toDatabaseSchema rows,
// which is synthesizeMysql(25) at the documented default --mysql-tables.
const checkMysqlAnalyzeSynthetic = () => {
  const analysis = mysqlService.analyze(mysqlSynthetic);
  if (analysis.diagnostics.length !== 0 || analysis.ast === undefined) {
    throw new Error(`${mysqlLabel}: the synthetic schema must analyze cleanly with an AST`);
  }
};
if (mysqlParse(mysqlSynthetic).length !== mysqlSyntheticStatements) {
  throw new Error(`${mysqlLabel}: statement count does not match the generator`);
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
    `\`languageService.analyze\` imported from libs/mysql/src/language-service.ts (internal, no ` +
    `package export); ${mysqlAnalyzeInputs.length} explicit named fixtures (no recursive glob) plus ` +
    `the deterministic synthetic schema (synthesizeMysql(${mysqlTableCount}) at the documented ` +
    `default --mysql-tables); ${demoIterations.warmup} warm-up + ${demoIterations.runs} samples per ` +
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
