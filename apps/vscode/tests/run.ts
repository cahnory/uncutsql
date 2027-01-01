import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { build } from "tsdown";

// Bundles a dialect package into a self-contained ESM stand-in under
// node_modules, so bare specifiers resolve from the temporary workspace
// without relying on type stripping in the extension host. The entry is a
// build input, not an import: apps/vscode gains no dialect dependency.
async function standIn(root: string, name: string, entry: string, version?: string) {
  const outDir = join(root, "node_modules", name);
  await build({
    // As in tsdown.config.ts: jsonc-parser's UMD `main` requires `./impl/*` at run time.
    alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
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
  // The version comes from the source package, so the Dialect item shows a known one.
  const source = JSON.parse(
    await readFile(join(dirname(resolve(entry)), "../package.json"), "utf8"),
  );
  await writeFile(
    join(outDir, "package.json"),
    JSON.stringify({
      exports: { ".": "./index.js", "./package.json": "./package.json" },
      name,
      type: "module",
      version: version ?? source.version,
    }),
  );
}

// The .app bundle that contains the `code` CLI, or undefined when the CLI does
// not live inside one (the launcher then falls back to the CLI itself).
function macApp(cli: string): string | undefined {
  const which = spawnSync("which", [cli], { encoding: "utf8" });
  const path = which.status === 0 ? which.stdout.trim() : cli;
  try {
    return /^(.*?\.app)\//.exec(realpathSync(path))?.[1];
  } catch {
    return undefined;
  }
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
  await standIn(
    directory,
    "@uncutsql/sqlite",
    join(import.meta.dirname, "../../../libs/sqlite/src/index.ts"),
  );
  const sqlite = join(directory, "sqlite");
  await cp(join(import.meta.dirname, "../../demo/examples/multipart"), sqlite, { recursive: true });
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
  await standIn(
    directory,
    "@uncutsql/postgresql",
    join(import.meta.dirname, "../../../libs/postgresql/src/index.ts"),
  );
  await cp(join(import.meta.dirname, "fixtures/postgresql"), join(directory, "postgresql"), {
    recursive: true,
  });
  await standIn(
    directory,
    "@uncutsql/mysql",
    join(import.meta.dirname, "../../../libs/mysql/src/index.ts"),
  );
  for (const name of ["mysql", "sqlite-script", "postgresql-script", "postgresql-order"]) {
    await cp(join(import.meta.dirname, "fixtures", name), join(directory, name), {
      recursive: true,
    });
  }
  // Mapper profiles `application` and `plain` of the SQLite demo, resolved from this workspace.
  await standIn(
    directory,
    "@uncutsql/typescript",
    join(import.meta.dirname, "../../../libs/typescript/src/index.ts"),
  );
  await cp(join(import.meta.dirname, "../../demo/examples/codegen"), join(directory, "codegen"), {
    recursive: true,
  });
  // A mapper module that loads but is not a mapper: mapping is off, the rest keeps working.
  await folder("broken-mapper", {
    "mapper.mjs": "export default {};\n",
    "uncutsql.config.json": JSON.stringify({
      dialect: "@uncutsql/sqlite",
      mappers: { broken: { plugin: "./mapper.mjs" } },
    }),
    "users.uncut.sql":
      "CREATE TABLE users (\n  id INTEGER PRIMARY KEY\n);\n\nCREATE TABLE posts (\n  id INTEGER PRIMARY KEY,\n  author INTEGER REFERENCES users(id)\n);\n",
  });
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
  await folder("standalone-down", {
    "uncutsql.config.json": JSON.stringify({ schema: "undo.down.sql" }),
    "undo.down.sql": table,
  });
  // A draft whose up adds a column that its down reads (ADR 0046 Decision 6).
  await folder("down-analysis", {
    "draft.down.sql": "UPDATE users SET email = NULL;\n",
    "draft.up.sql":
      "CREATE TABLE users (id INTEGER PRIMARY KEY);\nALTER TABLE users ADD COLUMN email TEXT;\n",
    "uncutsql.config.json": JSON.stringify({ dialect: "@uncutsql/sqlite" }),
  });
  await folder("single-file", {
    "tables.sql": table,
    "uncutsql.config.json": JSON.stringify({ schema: "tables.sql" }),
  });
  // Workspace @uncutsql/cli installations: one in the supported range (the bundled version), one outside it.
  const cliEntry = join(import.meta.dirname, "../../../libs/cli/src/api.ts");
  const cliVersion = JSON.parse(
    await readFile(join(import.meta.dirname, "../../../libs/cli/package.json"), "utf8"),
  ).version;
  const outOfRange = `${Number(cliVersion.split(".")[0]) + 1}.0.0`;
  for (const [name, version] of [
    ["workspace-cli", cliVersion],
    ["outdated-cli", outOfRange],
  ]) {
    await folder(name, {
      "uncutsql.config.json": JSON.stringify({ dialect: "@uncutsql/sqlite" }),
      "users.uncut.sql": table,
    });
    await standIn(join(directory, name), "@uncutsql/cli", cliEntry, version);
  }
  // pnpm's layout for workspace-cli: node_modules/@uncutsql/cli links into node_modules/.pnpm, so
  // Select Version must store the linked path, not the versioned real path.
  const modules = join(directory, "workspace-cli", "node_modules");
  const linked = join(modules, "@uncutsql", "cli");
  const store = join(
    modules,
    ".pnpm",
    `@uncutsql+cli@${cliVersion}`,
    "node_modules",
    "@uncutsql",
    "cli",
  );
  await mkdir(dirname(store), { recursive: true });
  await rename(linked, store);
  await symlink(store, linked, "dir");
  const workspace = join(directory, "uncutsql.code-workspace");
  await writeFile(
    workspace,
    JSON.stringify({
      folders: [
        "sqlite",
        "postgresql",
        "mysql",
        "sqlite-script",
        "postgresql-script",
        "postgresql-order",
        "codegen",
        "broken-mapper",
        "loose",
        "relative",
        "no-service",
        "standalone-down",
        "down-analysis",
        "single-file",
        "workspace-cli",
        "outdated-cli",
      ].map((path) => ({ path })),
    }),
  );
  const args = [
    "--new-window",
    "--disable-extensions",
    "--disable-workspace-trust",
    "--user-data-dir",
    join(directory, "profile"),
    "--extensions-dir",
    join(directory, "extensions"),
    "--extensionDevelopmentPath=" + join(import.meta.dirname, ".."),
    "--extensionTestsPath=" + join(import.meta.dirname, "host.cjs"),
    workspace,
  ];
  const cli = process.env.VSCODE_CLI ?? "code";
  const app = process.platform === "darwin" ? macApp(cli) : undefined;
  const log = join(directory, "vscode.log");
  // On macOS, `open -n -g -j -W` starts a separate instance hidden and in the
  // background, so the test window does not take focus from the user's work.
  const result = app
    ? spawnSync(
        "open",
        ["-n", "-g", "-j", "-W", "--stdout", log, "--stderr", log, "-a", app, "--args", ...args],
        {
          stdio: "inherit",
        },
      )
    : spawnSync(cli, ["--wait", ...args], { stdio: "inherit" });
  if (result.error) {
    throw result.error;
  }
  const failure = await readFile(join(directory, "host-tests-failed"), "utf8").catch(() => "");
  if (failure) {
    const output = app ? await readFile(log, "utf8").catch(() => "") : "";
    throw new Error(
      "Extension-host checks failed:\n" + failure + (output ? "\nVS Code output:\n" + output : ""),
    );
  }
  if (result.status !== 0) {
    throw new Error("VS Code exited with status " + result.status);
  }
  const report = JSON.parse(await readFile(join(directory, "host-tests-passed"), "utf8"));
  console.log(
    "VS Code verified navigation, hover, Outline, project diagnostics, rename and completion in the sqlite," +
      " postgresql, mysql, loose, relative and no-service folders, and script semantics in the sqlite-script and" +
      " postgresql-script folders, and the mapping of the codegen and broken-mapper folders, and the Version item with the workspace" +
      " installations of the workspace-cli and outdated-cli folders, and down analysis in the down-analysis folder.",
  );
  console.log(`Dynamic load of the @uncutsql/sqlite stand-in: ${report.loadMs.toFixed(1)} ms.`);
} finally {
  await rm(directory, { force: true, recursive: true });
}
