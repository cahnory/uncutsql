import { globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

import ts from "typescript";

// Project dependencies permitted by the code-generation architecture.
// Non-project packages remain subject to their usual package manifest checks.
const boundaries = {
  cli: ["codec", "core"],
  conformance: ["codec", "core"],
  core: [],
  duckdb: ["codec", "conformance", "core"],
  "duckdb-driver": ["conformance", "core", "duckdb"],
  "generator-effect": ["core", "typescript"],
  "generator-kysely": ["core", "typescript", "kysely"],
  // The conformance edges are test-only, checked below.
  mariadb: ["codec", "conformance", "core", "mysql"],
  "mariadb-driver": ["conformance", "core", "mariadb", "mysql-driver"],
  mysql: ["codec", "conformance", "core"],
  "mysql-driver": ["conformance", "core", "mysql"],
  postgresql: ["codec", "conformance", "core"],
  "postgresql-driver": ["conformance", "core", "postgresql"],
  sqlite: ["codec", "conformance", "core"],
  "sqlite-driver": ["conformance", "core", "sqlite"],
  typescript: ["core"],
} as const;
const conformancePackage = "@uncutsql/conformance";
const libs = resolve("libs");
const errors: string[] = [];
for (const [owner, allowed] of Object.entries(boundaries)) {
  const dir = resolve(libs, owner);
  const allowedPackages = new Set(
    [owner, ...allowed].map((name) => (name === "kysely" ? name : "@uncutsql/" + name)),
  );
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
      if (dependency === conformancePackage && field !== "devDependencies") {
        errors.push(`${file}: ${conformancePackage} is allowed only in devDependencies`);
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
        "decodeTypeScriptApplicationSchema",
        "makeTypeScriptFileGenerator",
        "typeScriptApplicationContract",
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
              !item.isTypeOnly && !contractExports.has((item.propertyName ?? item.name).text),
          )
        ) {
          errors.push(`${path}: use the public application contract from the generator`);
        }
      }
    }
    const info = ts.preProcessFile(text, true, true);
    for (const item of info.importedFiles) {
      check(path, item.fileName);
      if (source.startsWith("src" + sep) && /^@uncutsql\/conformance(\/|$)/.test(item.fileName)) {
        errors.push(`${path}: ${conformancePackage} may be imported only from tests/`);
      }
      // PostgreSQL, MySQL, MariaDB and DuckDB dialect sources and every conformance source stay
      // driver-free; only a dialect's native test harness may use a database client.
      if (
        ((["postgresql", "mysql", "mariadb", "duckdb"].includes(owner) &&
          source.startsWith("src" + sep)) ||
          owner === "conformance") &&
        /^(pg|embedded-postgres|@embedded-postgres\/[^/]+|mysql|mysql2|mysql-memory-server|node:sqlite|@duckdb\/[^/]+|duckdb)(\/|$)/.test(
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
// The MySQL packages never name their derivative (ADR 0012, Decision 5): any file under their src/
// and tests/, fixtures included, whatever its extension.
const derivative = /mariadb/i;
for (const owner of ["mysql", "mysql-driver"]) {
  const dir = resolve(libs, owner);
  for (const source of globSync(["src/**/*", "tests/**/*"], { cwd: dir, withFileTypes: true })) {
    if (!source.isFile()) {
      continue;
    }
    const path = resolve(source.parentPath, source.name);
    const text = readFileSync(path, "latin1");
    const line = text.split("\n").findIndex((content) => derivative.test(content));
    if (line !== -1) {
      errors.push(`${path}:${line + 1}: ${owner} must not name MariaDB`);
    }
  }
}
if (errors.length) {
  throw new Error(errors.join("\n"));
}
