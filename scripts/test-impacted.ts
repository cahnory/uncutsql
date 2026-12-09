// node scripts/test-impacted.ts [--base <ref>] [--only <package>…] [--dry-run] [file…]: runs the
// test files that the changes since <ref> (origin/main by default: committed, staged, unstaged and
// untracked) can affect, after printing which changed files selected them; given files, it takes
// them as the changes instead. --only runs the tests of the named packages only (CI's Node.js
// compatibility jobs, each on a group). --dry-run prints the selection without running it.
//
// A test file depends on what it reaches from itself and from the `.ts` files its package's `test`
// script names (global setup, reporter):
//   - imports, workspace packages resolving through their `exports`;
//   - paths written from the file: `new URL("…", import.meta.url)` or `join(import.meta.dirname,
//     "…")`. A `.ts` path is followed like an import (the CLI a test spawns); a directory covers
//     everything in it (and its `.ts` and `.json` files are followed); a template stops at its
//     first `${` and covers what starts with it; a path given by a variable covers its package;
//   - a workspace package name written as a string, in code or JSON: the CLI loads its plugins
//     from such names.
// The `test-paths-from-file` lint rule keeps test paths in those forms.
//
// A changed file that no test reaches runs its package's tests (labeled `fallback`, the paths worth
// rewriting); a package's package.json runs it and the packages depending on it; the lockfile,
// workspace and TypeScript configurations run everything; other files outside packages run nothing.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { posix } from "node:path";
import { parseArgs } from "node:util";

import ts from "typescript";

import { root, workspacePackages } from "./release/workspace.ts";

interface Package {
  dependencies: string[];
  /** Repository-relative, without a trailing slash. */
  dir: string;
  exports: Record<string, string>;
  name: string;
  suite: Suite | undefined;
}

/** A package's `test` script, and the test files it runs. */
interface Suite {
  command: string;
  /** The `.ts` files the command itself names: every test of the package depends on them. */
  shared: string[];
  tests: string[];
}

/** What a module depends on, besides the modules it is reached from. */
interface Dependencies {
  /** Files it imports, spawns or reads. */
  files: string[];
  /** Directories or path beginnings it reads from: they cover every file starting with them. */
  prefixes: string[];
}

const { positionals, values: options } = parseArgs({
  allowPositionals: true,
  options: {
    base: { default: "origin/main", type: "string" },
    "dry-run": { type: "boolean" },
    only: { multiple: true, type: "string" },
  },
});

const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const lines = (text: string) => text.split("\n").filter(Boolean);

/**
 * Root files that every test depends on: dependencies, workspace and TypeScript settings. The root
 * package.json is not one: a dependency change there changes the lockfile too.
 */
const everything = /^(pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|tsconfig[^/]*\.json)$/;
/** Package root files no test runs. */
const inert = /^(README\.md|CHANGELOG\.md|DEVELOPMENT\.md|LICENSE)$/;
const code = /\.[cm]?[jt]s$/;
const followed = /\.([cm]?[jt]s|json)$/;

const files = lines(git("ls-files", "-co", "--exclude-standard")).toSorted();
const packages = readPackages();
const byName = new Map(packages.map((p) => [p.name, p]));
const scanned = new Map<string, Dependencies>();

function readPackages(): Package[] {
  return workspacePackages().map((p) => {
    const manifest = JSON.parse(readFileSync(posix.join(p.dir, "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
      exports?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    const dir = posix.relative(root, p.dir);
    const test = manifest.scripts?.test;
    return {
      dependencies: [...p.runtimeDependencies, ...Object.keys(manifest.devDependencies ?? {})],
      dir,
      exports: manifest.exports ?? {},
      name: p.name,
      suite: test === undefined ? undefined : parseSuite(dir, test),
    };
  });
}

/** Reads `test` scripts of the `node [--flag=value…] [file.ts…] glob…` form, the only one used. */
function parseSuite(dir: string, command: string): Suite {
  const words = command.split(/\s+/);
  const globs = words.filter((word) => word.includes("*"));
  if (words[0] !== "node" || globs.length === 0) {
    throw new Error(`${dir}: cannot read the test files of "${command}"`);
  }
  return {
    command,
    shared: words
      .map((word) => word.slice(word.indexOf("=") + 1))
      .filter((word) => !word.includes("*") && code.test(word))
      .map((word) => posix.join(dir, word)),
    tests: globSync(globs, { cwd: posix.join(root, dir) }).map((test) => posix.join(dir, test)),
  };
}

function packageOf(file: string): Package | undefined {
  return packages.find((p) => file.startsWith(`${p.dir}/`));
}

/** The file a workspace package specifier (`@uncutsql/core`, `@uncutsql/x/sub`) resolves to. */
function resolvePackage(specifier: string): string | undefined {
  const parts = specifier.split("/");
  const length = specifier.startsWith("@") ? 2 : 1;
  const target = byName.get(parts.slice(0, length).join("/"));
  const entry = target?.exports[["."].concat(parts.slice(length)).join("/")];
  return target && typeof entry === "string" ? posix.join(target.dir, entry) : undefined;
}

/** The file an import specifier written in `file` resolves to, when it is in the workspace. */
function resolveImport(file: string, specifier: string): string | undefined {
  if (specifier.startsWith(".")) {
    return posix.join(posix.dirname(file), specifier.replace(/[?#].*$/, ""));
  }
  return resolvePackage(specifier);
}

function isImportMeta(node: ts.Node, name: string): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.name.text === name
  );
}

/**
 * The path that `segments`, written relative to the directory of `file`, give: whole when every
 * segment is a plain literal, otherwise the literal text before the first unknown part.
 */
function pathFrom(file: string, segments: readonly ts.Expression[]): Dependencies {
  const texts: string[] = [];
  // Whether a part is unknown, and whether the text then stops inside a name (`schema-${…}`).
  let open = false;
  let cut = false;
  for (const segment of segments) {
    if (ts.isStringLiteral(segment) || ts.isNoSubstitutionTemplateLiteral(segment)) {
      texts.push(segment.text);
      continue;
    }
    open = true;
    if (ts.isTemplateExpression(segment) && segment.head.text !== "") {
      texts.push(segment.head.text);
      cut = !segment.head.text.endsWith("/");
    }
    break;
  }
  if (texts.length === 0) {
    // Nothing to read: the path may lead anywhere in the package.
    const own = packageOf(file);
    return { files: [], prefixes: [own ? `${own.dir}/` : `${posix.dirname(file)}/`] };
  }
  const path = posix.join(posix.dirname(file), ...texts);
  if (texts[0]!.startsWith("/") || path.startsWith("..")) {
    return { files: [], prefixes: [] };
  }
  if (cut) {
    return { files: [], prefixes: [path] };
  }
  const directory = path === "." ? "" : `${path.replace(/\/$/, "")}/`;
  return { files: open || path === "." ? [] : [path], prefixes: [directory] };
}

/** The dependencies of one file, read from its syntax (code) or its strings (JSON). */
function scan(file: string): Dependencies {
  const cached = scanned.get(file);
  if (cached) {
    return cached;
  }
  const found: Dependencies = { files: [], prefixes: [] };
  scanned.set(file, found);
  const path = posix.join(root, file);
  if (!followed.test(file) || !existsSync(path)) {
    return found;
  }
  const text = readFileSync(path, "utf8");
  const named = (specifier: string) => {
    const target = resolvePackage(specifier);
    if (target) {
      found.files.push(target);
    }
  };
  if (file.endsWith(".json")) {
    for (const [, value] of text.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
      named(value!);
    }
    return found;
  }
  const add = (dependencies: Dependencies) => {
    found.files.push(...dependencies.files);
    found.prefixes.push(...dependencies.prefixes);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      // Type-only imports are erased before running: type checks cover them, not tests.
      const typeOnly = ts.isImportDeclaration(node)
        ? node.importClause?.isTypeOnly === true
        : node.isTypeOnly;
      const specifier = node.moduleSpecifier;
      const target =
        !typeOnly && specifier && ts.isStringLiteral(specifier)
          ? resolveImport(file, specifier.text)
          : undefined;
      if (target) {
        found.files.push(target);
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      const [first, ...rest] = node.arguments;
      const loads =
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        isImportMeta(node.expression, "resolve") ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require");
      if (loads && first && ts.isStringLiteralLike(first)) {
        const target = resolveImport(file, first.text);
        if (target) {
          found.files.push(target);
        }
      }
      if (first && isImportMeta(first, "dirname")) {
        add(pathFrom(file, rest));
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      node.arguments?.length === 2 &&
      isImportMeta(node.arguments[1]!, "url")
    ) {
      add(pathFrom(file, [node.arguments[0]!]));
    } else if (ts.isStringLiteralLike(node)) {
      named(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest));
  return found;
}

/** The files `start` reaches, `start` included. */
function closure(start: readonly string[]): Set<string> {
  const reached = new Set<string>();
  const pending = [...start];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (reached.has(file)) {
      continue;
    }
    reached.add(file);
    const { files: targets, prefixes } = scan(file);
    pending.push(...targets.filter((target) => code.test(target) || target.endsWith(".json")));
    for (const prefix of prefixes) {
      pending.push(...files.filter((f) => f.startsWith(prefix) && followed.test(f)));
    }
  }
  return reached;
}

/** Whether `module`, reached by a test, makes it depend on `changed`. */
function covers(module: string, changed: string): boolean {
  if (module === changed) {
    return true;
  }
  const { files: targets, prefixes } = scan(module);
  return targets.includes(changed) || prefixes.some((prefix) => changed.startsWith(prefix));
}

function changedFiles(): string[] {
  if (positionals.length > 0) {
    return positionals.map((file) => posix.relative(root, posix.resolve(file)));
  }
  const base = git("merge-base", options.base!, "HEAD").trim();
  return [
    ...new Set([
      ...lines(git("diff", "--name-only", "--no-renames", base)),
      ...lines(git("ls-files", "-o", "--exclude-standard")),
    ]),
  ].toSorted();
}

/** `name` and the packages depending on it, directly or not. */
function dependents(name: string): Package[] {
  const found = new Set([name]);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    for (const p of packages) {
      if (p.dependencies.some((dependency) => found.has(dependency))) {
        found.add(p.name);
      }
    }
  }
  return packages.filter((p) => found.has(p.name));
}

const suites = packages.filter((p): p is Package & { suite: Suite } => p.suite !== undefined);
const reach = new Map<string, Set<string>>();
for (const p of suites) {
  const shared = closure(p.suite.shared);
  for (const test of p.suite.tests) {
    reach.set(test, new Set([...closure([test]), ...shared]));
  }
}

const selected = new Set<string>();
const report: string[] = [];
const select = (tests: readonly string[]) => tests.forEach((test) => selected.add(test));
const testsOf = (list: readonly Package[]) => list.flatMap((p) => p.suite?.tests ?? []);
const changed = changedFiles();
for (const file of changed) {
  const own = packageOf(file);
  const local = own ? file.slice(own.dir.length + 1) : file;
  const reached = [...reach].filter(([, modules]) => [...modules].some((m) => covers(m, file)));
  select(reached.map(([test]) => test));
  if (!own && everything.test(file)) {
    select([...reach.keys()]);
    report.push(`all       ${file}`);
  } else if (own && local === "package.json") {
    const affected = dependents(own.name);
    select(testsOf(affected));
    report.push(`manifest  ${file} → ${affected.map((p) => p.name).join(", ")}`);
  } else if (reached.length > 0) {
    report.push(`reached   ${file} → ${reached.length} test file(s)`);
  } else if (own?.suite && !inert.test(local)) {
    select(own.suite.tests);
    report.push(`fallback  ${file} → ${own.name}`);
  } else {
    report.push(`none      ${file}`);
  }
}

const runs = suites.flatMap((p) => {
  if (options.only !== undefined && !options.only.includes(p.name)) {
    return [];
  }
  const tests = p.suite.tests.filter((test) => selected.has(test));
  if (tests.length === 0) {
    return [];
  }
  const command =
    tests.length === p.suite.tests.length
      ? p.suite.command
      : [
          ...p.suite.command.split(/\s+/).filter((word) => !word.includes("*")),
          ...tests.map((test) => posix.relative(p.dir, test)),
        ].join(" ");
  return [{ command, package: p, tests }];
});

console.log(
  positionals.length > 0
    ? `Given: ${changed.length} file(s)`
    : `Changed since ${options.base}: ${changed.length} file(s)`,
);
console.log(report.map((line) => `  ${line}`).join("\n"));
const considered = suites.filter((p) => options.only?.includes(p.name) ?? true);
console.log(
  `Selected ${runs.reduce((sum, run) => sum + run.tests.length, 0)} of ${testsOf(considered).length} test files in ${runs.length} package(s).`,
);
if (options["dry-run"]) {
  for (const run of runs) {
    console.log(`\n${run.package.name}: ${run.command}`);
  }
} else {
  process.exitCode = await runAll(runs);
}

/** Runs the commands a few packages at a time, printing each output whole; 1 when one fails. */
async function runAll(list: typeof runs): Promise<number> {
  const failed: string[] = [];
  const queue = [...list];
  const bin = (dir: string) => posix.join(root, dir, "node_modules/.bin");
  const worker = async () => {
    for (let run = queue.shift(); run; run = queue.shift()) {
      const output: Buffer[] = [];
      const child = spawn("sh", ["-c", run.command], {
        cwd: posix.join(root, run.package.dir),
        env: {
          ...process.env,
          PATH: [bin(run.package.dir), bin("."), process.env.PATH].join(":"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
      const status = await new Promise<number | null>((done) => child.on("close", done));
      console.log(`\n── ${run.package.name} (${run.tests.length} test file(s))`);
      process.stdout.write(Buffer.concat(output));
      if (status !== 0) {
        failed.push(run.package.name);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, worker));
  if (failed.length > 0) {
    console.log(`\nFailed: ${failed.join(", ")}`);
    return 1;
  }
  return 0;
}
