import { open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";

import { Effect } from "effect";
import { applyEdits, modify } from "jsonc-parser";

import { isJsonConfig, record } from "./config.ts";
import type { ConfigSource } from "./config.ts";
import { tryFileSystem } from "./file-system.ts";
import { parseJsonc } from "./json.ts";
import { ConfigurationError } from "./shared-config.ts";

const failure = (cause: unknown) =>
  new ConfigurationError({ message: cause instanceof Error ? cause.message : String(cause) });

export const configUpdate = (source: ConfigSource | undefined, changes: Record<string, unknown>) =>
  Effect.gen(function* () {
    if (!source) {
      return JSON.stringify(changes, null, 2) + "\n";
    }
    const { path, text } = source;
    if (!isJsonConfig(path)) {
      // Keep executable config expressions, imports and comments intact.
      const ts = yield* Effect.tryPromise({ catch: failure, try: () => import("typescript") });
      const updated = updateModule(ts, path, text, changes);
      return updated === undefined
        ? yield* new ConfigurationError({
            message: `Cannot update ${path}: use an export default expression for the configuration.`,
          })
        : updated;
    }
    // Edit the JSON in place, so comments and layout stay as they were.
    const document = yield* parseJsonc(text).pipe(Effect.mapError(failure));
    if (
      !record(document) ||
      (source.manifest && "uncutsql" in document && !record(document.uncutsql))
    ) {
      return yield* new ConfigurationError({
        message: `Cannot update ${path}: the configuration is not a JSON object.`,
      });
    }
    const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "  ";
    const formattingOptions = {
      eol: text.includes("\r\n") ? "\r\n" : "\n",
      insertSpaces: !indent.includes("\t"),
      tabSize: indent.includes("\t") ? 1 : indent.length,
    };
    let updated = text;
    for (const [key, value] of Object.entries(changes)) {
      const path = source.manifest ? ["uncutsql", key] : [key];
      updated = yield* Effect.try({
        catch: failure,
        try: () => applyEdits(updated, modify(updated, path, value, { formattingOptions })),
      });
    }
    return updated;
  });

/** The updated text of a JS or TS configuration, or undefined when it has no default export. */
const updateModule = (
  ts: typeof import("typescript"),
  path: string,
  text: string,
  changes: Record<string, unknown>,
) => {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const assignment = file.statements.find(ts.isExportAssignment);
  const withChanges = (base: string) =>
    "{\n  ...(" + base + "),\n" + JSON.stringify(changes, null, 2).slice(2);
  if (assignment) {
    const expression = assignment.expression;
    const start = expression.getStart(file);
    return (
      text.slice(0, start) +
      withChanges(text.slice(start, expression.end)) +
      text.slice(expression.end)
    );
  }
  for (const declaration of file.statements) {
    if (!ts.isExportDeclaration(declaration) || !declaration.exportClause) {
      continue;
    }
    const clause = declaration.exportClause;
    if (!ts.isNamedExports(clause)) {
      continue;
    }
    const item = clause.elements.find((element) => element.name.text === "default");
    if (!item) {
      continue;
    }
    const originalName = (item.propertyName ?? item.name).getText(file);
    const remaining = clause.elements
      .filter((element) => element !== item)
      .map((element) => element.getText(file));
    const suffix = text.slice(clause.end, declaration.end);
    let base = originalName;
    let replacement = remaining.length ? `export { ${remaining.join(", ")} }${suffix}` : "";
    if (declaration.moduleSpecifier) {
      base = "uncutsqlBaseConfig";
      while (text.includes(base)) {
        base += "_";
      }
      replacement += `\nimport { ${originalName} as ${base} }${suffix}\n`;
    }
    return (
      text.slice(0, declaration.getStart(file)) +
      replacement +
      text.slice(declaration.end) +
      `\nexport default ${withChanges(base)};\n`
    );
  }
  if (/\.c[jt]s$/.test(path) || !ts.isExternalModule(file)) {
    return text + `\n;module.exports = ${withChanges("module.exports")};\n`;
  }
  return undefined;
};

export const saveConfigUpdate = (source: ConfigSource, updated: string) =>
  Effect.gen(function* () {
    const path = yield* tryFileSystem(() => realpath(source.path));
    const stage = path + ".uncutsql-init.tmp";
    let published = false;
    yield* Effect.acquireUseRelease(
      tryFileSystem(() => open(stage, "wx", 0o600)),
      (handle) =>
        Effect.gen(function* () {
          if ((yield* tryFileSystem(() => readFile(path, "utf8"))) !== source.text) {
            return yield* new ConfigurationError({
              message: `Configuration changed during initialization: ${path}. Run init again.`,
            });
          }
          yield* tryFileSystem(async () => {
            await handle.writeFile(updated);
            await handle.chmod((await stat(path)).mode & 0o777);
            await handle.close();
            await rename(stage, path);
          });
          published = true;
        }),
      (handle) =>
        tryFileSystem(() => handle.close()).pipe(
          Effect.andThen(published ? Effect.void : tryFileSystem(() => unlink(stage))),
        ),
    );
  });
