import { globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

import ts from "typescript";

// Project dependencies permitted by the code-generation architecture.
// Non-project packages remain subject to their usual package manifest checks.
const boundaries = {
  cli: ["codec", "core"],
  core: [],
  "generator-effect": ["core", "typescript"],
  "generator-kysely": ["core", "typescript", "kysely"],
  postgresql: ["codec", "core"],
  "postgresql-driver": ["core", "postgresql"],
  sqlite: ["codec", "core"],
  typescript: ["core"],
} as const;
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
      // Dialect sources stay driver-free; only the native test harness may use a PostgreSQL client.
      if (
        owner === "postgresql" &&
        source.startsWith("src" + sep) &&
        /^(pg|embedded-postgres|@embedded-postgres\/[^/]+)(\/|$)/.test(item.fileName)
      ) {
        errors.push(
          `${path}: dialect sources must not import a PostgreSQL driver: ${item.fileName}`,
        );
      }
    }
  }
}
if (errors.length) {
  throw new Error(errors.join("\n"));
}
