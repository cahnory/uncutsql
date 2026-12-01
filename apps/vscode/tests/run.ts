import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { build } from "tsdown";

// Bundles a dialect package into a self-contained ESM stand-in under
// node_modules, so bare specifiers resolve from the temporary workspace
// without relying on type stripping in the extension host. The entry is a
// build input, not an import: apps/vscode gains no dialect dependency.
async function standIn(root: string, name: string, entry: string) {
  const outDir = join(root, "node_modules", name);
  await build({
    config: false,
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
    dts: false,
    entry: { index: resolve(entry) },
    format: ["esm"],
    logLevel: "warn",
    outDir,
    outExtensions: () => ({ js: ".js" }),
    platform: "node",
  });
  await writeFile(
    join(outDir, "package.json"),
    JSON.stringify({ exports: { ".": "./index.js" }, name, type: "module" }),
  );
}

const directory = await mkdtemp(join(tmpdir(), "uncutsql-vscode-"));
const folder = async (name: string, files: Record<string, string>) => {
  const path = join(directory, name);
  await mkdir(path, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    await writeFile(join(path, file), text);
  }
};
try {
  await standIn(directory, "@uncutsql/sqlite", "../../libs/sqlite/src/index.ts");
  const sqlite = join(directory, "sqlite");
  await cp("../demo/examples/multipart", sqlite, { recursive: true });
  const config = JSON.parse(await readFile(join(sqlite, "uncutsql.config.json"), "utf8"));
  if (config.dialect !== "@uncutsql/sqlite") {
    throw new Error("The multipart demo must select @uncutsql/sqlite");
  }
  // A same-named declaration outside config.schema must never become an F12 target.
  await folder("sqlite", { "decoy.uncut.sql": "CREATE TABLE users (id INT);" });
  // A same-file reference (and an unresolved one) for the hover checks; the demo itself is untouched.
  await writeFile(
    join(sqlite, "schema/blog/tags.uncut.sql"),
    "CREATE TABLE tags (\n  id INTEGER PRIMARY KEY,\n  parent INTEGER REFERENCES tags(id),\n  owner INTEGER REFERENCES nowhere(id)\n);\n",
  );
  await standIn(directory, "@uncutsql/postgresql", "../../libs/postgresql/src/index.ts");
  await cp("tests/fixtures/postgresql", join(directory, "postgresql"), { recursive: true });
  const table = "CREATE TABLE users (\n  id INTEGER PRIMARY KEY,\n  name TEXT\n);\n";
  await folder("loose", { "users.uncut.sql": table });
  await folder("relative", {
    "dialect.mjs": 'export { languageService } from "@uncutsql/sqlite";\n',
    "uncutsql.config.json": JSON.stringify({ dialect: "./dialect.mjs" }),
    "users.uncut.sql": table,
  });
  await folder("no-service", {
    "dialect.mjs": "export default {};\n",
    "uncutsql.config.json": JSON.stringify({ dialect: "./dialect.mjs" }),
    "users.uncut.sql": table,
  });
  const workspace = join(directory, "uncutsql.code-workspace");
  await writeFile(
    workspace,
    JSON.stringify({
      folders: ["sqlite", "postgresql", "loose", "relative", "no-service"].map((path) => ({
        path,
      })),
    }),
  );
  const result = spawnSync(
    process.env.VSCODE_CLI ?? "code",
    [
      "--new-window",
      "--wait",
      "--disable-extensions",
      "--disable-workspace-trust",
      "--user-data-dir",
      join(directory, "profile"),
      "--extensions-dir",
      join(directory, "extensions"),
      "--extensionDevelopmentPath=" + resolve("."),
      "--extensionTestsPath=" + resolve("tests/host.cjs"),
      workspace,
    ],
    { stdio: "inherit" },
  );
  if (result.error) {
    throw result.error;
  }
  const failure = await readFile(join(directory, "host-tests-failed"), "utf8").catch(() => "");
  if (failure) {
    throw new Error("Extension-host checks failed:\n" + failure);
  }
  if (result.status !== 0) {
    throw new Error("VS Code exited with status " + result.status);
  }
  const report = JSON.parse(await readFile(join(directory, "host-tests-passed"), "utf8"));
  console.log(
    "VS Code verified navigation, hover, Outline, project diagnostics and rename in the sqlite, postgresql, loose," +
      " relative and no-service folders.",
  );
  console.log(`Dynamic load of the @uncutsql/sqlite stand-in: ${report.loadMs.toFixed(1)} ms.`);
} finally {
  await rm(directory, { force: true, recursive: true });
}
