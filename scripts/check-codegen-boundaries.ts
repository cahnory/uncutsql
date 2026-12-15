import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

import ts from "typescript";

// Project dependencies permitted by the code-generation architecture.
// Non-project packages remain subject to their usual package manifest checks.
const boundaries = {
  cli: ["codec", "core"],
  conformance: ["codec", "core"],
  core: [],
  d1: ["codec", "conformance", "core", "sqlite"],
  "d1-driver": ["conformance", "core", "d1", "sqlite"],
  duckdb: ["codec", "conformance", "core"],
  "duckdb-driver": ["conformance", "core", "duckdb"],
  "generator-effect": ["core", "typescript"],
  "generator-kysely": ["core", "typescript", "kysely"],
  "generator-query": ["core", "typescript"],
  "generator-zod": ["core", "typescript"],
  // The conformance edges are test-only, checked below.
  libsql: ["codec", "conformance", "core", "sqlite"],
  "libsql-driver": ["conformance", "core", "libsql", "sqlite", "sqlite-driver"],
  mariadb: ["codec", "conformance", "core", "mysql"],
  "mariadb-driver": ["conformance", "core", "mariadb", "mysql-driver"],
  mysql: ["codec", "conformance", "core"],
  "mysql-driver": ["conformance", "core", "mysql"],
  postgresql: ["codec", "conformance", "core"],
  "postgresql-driver": ["conformance", "core", "postgresql"],
  // The consumer of the graph schema: it receives the schema the generator writes, never derives
  // it, so it never knows the generator, its mapper or a dialect beyond its tests.
  query: ["typescript"],
  sqlite: ["codec", "conformance", "core"],
  "sqlite-driver": ["conformance", "core", "sqlite"],
  typescript: ["core"],
} as const;
// Edges only the tests may take: devDependencies, imported from tests/ alone. The generator replays
// SQL with real dialects in its tests; the consumer's tests take their schemas from the generator.
const testOnly: Record<string, readonly string[]> = {
  "generator-query": ["postgresql", "sqlite"],
  query: ["generator-query", "postgresql", "sqlite"],
};
const conformancePackage = "@uncutsql/conformance";
// Sources that run the mapper themselves: the graph schema of a SQL script without the CLI.
const mapperRunners = new Set([resolve("libs/generator-query/src/from-sql.ts")]);
const libs = resolve("libs");
const errors: string[] = [];
for (const [owner, allowed] of Object.entries(boundaries)) {
  const dir = resolve(libs, owner);
  // An edge may be declared before its package exists (d1-driver, ADR 0016 slice 4).
  if (!existsSync(resolve(dir, "package.json"))) {
    continue;
  }
  const tested = new Set((testOnly[owner] ?? []).map((name) => "@uncutsql/" + name));
  const allowedPackages = new Set([
    ...[owner, ...allowed].map((name) => (name === "kysely" ? name : "@uncutsql/" + name)),
    ...tested,
  ]);
  const check = (file: string, specifier: string) => {
    const target = specifier.startsWith(".")
      ? relative(libs, resolve(dirname(file), specifier)).split(sep)[0]
      : undefined;
    if (target && target !== owner) {
      errors.push(`${file}: import another package through its public contract: ${specifier}`);
      return;
    }
    const pkg = specifier.match(/^(@uncutsql\/[^/]+|kysely)(?:\/|$)/)?.[1];
    if (pkg && !allowedPackages.has(pkg)) {
      errors.push(`${file}: ${owner} cannot depend on ${pkg}`);
    }
  };
  const file = resolve(dir, "package.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    for (const dependency of Object.keys(manifest[field] ?? {})) {
      check(file, dependency);
      // The conformance suite is a test-only edge: a devDependency, never a runtime one.
      if (
        (dependency === conformancePackage || tested.has(dependency)) &&
        field !== "devDependencies"
      ) {
        errors.push(`${file}: ${dependency} is allowed only in devDependencies`);
      }
    }
  }
  for (const source of globSync(
    ["src/**/*.{ts,mts,cts,js,mjs,cjs}", "tests/**/*.{ts,mts,cts,js,mjs,cjs}"],
    { cwd: dir },
  )) {
    const path = resolve(dir, source);
    const text = readFileSync(path, "utf8");
    if (owner.startsWith("generator-") && source.startsWith("src" + sep)) {
      const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
      const contractExports = new Set([
        "addJsDocComment",
        "allocateAlias",
        "basePrimitive",
        "brandStatements",
        "compare",
        "computedEntry",
        "constStatement",
        "decimalPattern",
        "decodeTypeScriptApplicationSchema",
        "diagnosticError",
        "fitsDecimalCall",
        "fitsDecimalDeclaration",
        "foldNonFiniteBrands",
        "literalExpression",
        "makeTypeScriptFileGenerator",
        "namedImport",
        "objectLiteral",
        "printModule",
        "printNode",
        "quote",
        "renderValueTypes",
        "typeImport",
        "typeScriptApplicationContract",
        "union",
        "walkMappedModule",
        "withoutLimits",
      ]);
      for (const statement of tree.statements) {
        if (
          !ts.isImportDeclaration(statement) ||
          !ts.isStringLiteral(statement.moduleSpecifier) ||
          statement.moduleSpecifier.text !== "@uncutsql/typescript" ||
          statement.importClause?.isTypeOnly
        ) {
          continue;
        }
        const bindings = statement.importClause?.namedBindings;
        if (
          statement.importClause?.name ||
          !bindings ||
          !ts.isNamedImports(bindings) ||
          bindings.elements.some(
            (item) =>
              !item.isTypeOnly &&
              !contractExports.has((item.propertyName ?? item.name).text) &&
              !(mapperRunners.has(path) && (item.propertyName ?? item.name).text === "mapper"),
          )
        ) {
          errors.push(`${path}: use the public application contract from the generator`);
        }
      }
    }
    const info = ts.preProcessFile(text, true, true);
    for (const item of info.importedFiles) {
      check(path, item.fileName);
      const imported = item.fileName.match(/^@uncutsql\/[^/]+/)?.[0];
      if (
        source.startsWith("src" + sep) &&
        imported !== undefined &&
        (imported === conformancePackage || tested.has(imported))
      ) {
        errors.push(`${path}: ${imported} may be imported only from tests/`);
      }
      // PostgreSQL, MySQL, MariaDB, DuckDB, D1 and libSQL dialect sources and every conformance
      // source stay driver-free; only a dialect's native test harness may use a database client.
      if (
        ((["postgresql", "mysql", "mariadb", "duckdb", "d1", "libsql"].includes(owner) &&
          source.startsWith("src" + sep)) ||
          owner === "conformance") &&
        /^(pg|embedded-postgres|@embedded-postgres\/[^/]+|mysql|mysql2|mysql-memory-server|node:sqlite|@duckdb\/[^/]+|duckdb|miniflare|wrangler|libsql|@libsql\/[^/]+)(\/|$)/.test(
          item.fileName,
        )
      ) {
        errors.push(`${path}: ${owner} sources must not import a driver: ${item.fileName}`);
      }
      // The MariaDB driver reaches mysql2 only through @uncutsql/mysql-driver (ADR 0012).
      if (owner === "mariadb-driver" && /^mysql2(\/|$)/.test(item.fileName)) {
        errors.push(`${path}: ${owner} must not import mysql2: ${item.fileName}`);
      }
    }
  }
}
// Base packages never name their derivative: any file under their src/ and tests/, fixtures
// included, whatever its extension. MySQL does not know MariaDB (ADR 0012, Decision 5), and SQLite
// does not know D1 or its tooling (ADR 0016, Decision 7), libSQL or Turso (ADR 0017, Decision 7).
const derivatives = [
  { name: "MariaDB", owners: ["mysql", "mysql-driver"], pattern: /mariadb/i },
  {
    name: "D1, Cloudflare, Miniflare or Wrangler",
    owners: ["sqlite", "sqlite-driver"],
    pattern: /\bd1\b|cloudflare|miniflare|wrangler/i,
  },
  { name: "libSQL or Turso", owners: ["sqlite", "sqlite-driver"], pattern: /libsql|turso/i },
];
for (const { name, owners, pattern } of derivatives) {
  for (const owner of owners) {
    const dir = resolve(libs, owner);
    for (const source of globSync(["src/**/*", "tests/**/*"], { cwd: dir, withFileTypes: true })) {
      if (!source.isFile()) {
        continue;
      }
      const path = resolve(source.parentPath, source.name);
      const text = readFileSync(path, "latin1");
      const line = text.split("\n").findIndex((content) => pattern.test(content));
      if (line !== -1) {
        errors.push(`${path}:${line + 1}: ${owner} must not name ${name}`);
      }
    }
  }
}
// The extension reaches UncutSQL only through an installation typed as the @uncutsql/cli module
// (ADR 0044, Decision 4): its sources import @uncutsql/core and effect for types alone.
const extensionSources = resolve("apps/vscode/src");
for (const source of globSync("**/*.ts", { cwd: extensionSources })) {
  const path = resolve(extensionSources, source);
  const tree = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  for (const statement of tree.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !/^(@uncutsql\/core|effect)(\/|$)/.test(statement.moduleSpecifier.text)
    ) {
      continue;
    }
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    const typeOnly =
      clause?.isTypeOnly ||
      (!clause?.name &&
        bindings &&
        ts.isNamedImports(bindings) &&
        bindings.elements.every((item) => item.isTypeOnly));
    if (!typeOnly) {
      errors.push(
        `${path}: import ${statement.moduleSpecifier.text} for types only; call UncutSQL through the installation (@uncutsql/cli API)`,
      );
    }
  }
}
if (errors.length) {
  throw new Error(errors.join("\n"));
}
