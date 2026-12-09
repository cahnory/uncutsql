import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";

import { Effect, Schema } from "effect";

import { artifactPathSchema, CodegenError, generatedFileHeader } from "@uncutsql/core";

import type { GeneratedOutput } from "./codegen.ts";
import type { resolveConfig } from "./config.ts";
import { FileSystemError, hasCode, tryFileSystem } from "./file-system.ts";

type Settings = Effect.Success<ReturnType<typeof resolveConfig>>;
const headers = [
  Buffer.from(generatedFileHeader + "\n"),
  Buffer.from(generatedFileHeader + "\r\n"),
];
const hasHeader = (bytes: Buffer) =>
  headers.some((header) => bytes.subarray(0, header.length).equals(header));
const inspect = (path: string) =>
  tryFileSystem(() => lstat(path, { bigint: true })).pipe(
    Effect.catchIf(hasCode("ENOENT"), () => Effect.succeed(undefined)),
  );
const within = (root: string, file: string) =>
  file === root || file.startsWith(root.endsWith(sep) ? root : root + sep);
// Also detect aliases of prospective files on commonly case-insensitive platforms.
const pathKey = (path: string) =>
  process.platform === "darwin" || process.platform === "win32"
    ? path.normalize("NFC").toLowerCase()
    : path;
const refuse = (message: string) => Effect.fail(new FileSystemError({ message }));

const canonical = (path: string): Effect.Effect<string, FileSystemError> =>
  tryFileSystem(() => realpath(path)).pipe(
    Effect.catchIf(hasCode("ENOENT"), (error) =>
      Effect.gen(function* () {
        if (yield* inspect(path)) {
          return yield* error;
        }
        return join(yield* canonical(dirname(path)), basename(path));
      }),
    ),
  );

const directoryPath = (anchor: string, directory: string) =>
  Effect.gen(function* () {
    if ((yield* tryFileSystem(() => realpath(anchor))) !== anchor) {
      return yield* refuse(`Output directory changed since preflight: ${anchor}`);
    }
    const parts = relative(anchor, directory).split(sep).filter(Boolean);
    let path = anchor;
    for (const part of parts) {
      path = join(path, part);
      const info = yield* inspect(path);
      if (info && !info.isDirectory()) {
        return yield* refuse(`Expected a directory without symlinks: ${path}`);
      }
    }
  });

const snapshot = (path: string) =>
  Effect.gen(function* () {
    const info = yield* inspect(path);
    if (!info) {
      return undefined;
    }
    if (!info.isFile() || info.nlink !== 1n) {
      return yield* refuse(`Expected a regular generated file with one filesystem link: ${path}`);
    }
    return yield* Effect.acquireUseRelease(
      tryFileSystem(() =>
        open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
      ),
      (handle) =>
        Effect.gen(function* () {
          const actual = yield* tryFileSystem(() => handle.stat({ bigint: true }));
          if (
            info.dev !== actual.dev ||
            info.ino !== actual.ino ||
            info.ctimeNs !== actual.ctimeNs
          ) {
            return yield* refuse(`Output changed during inspection: ${path}`);
          }
          const bytes = yield* tryFileSystem(() => handle.readFile());
          if (!hasHeader(bytes)) {
            return yield* refuse(`Existing file lacks the UncutSQL ownership header: ${path}`);
          }
          return { bytes, info };
        }),
      (handle) => tryFileSystem(() => handle.close()),
    );
  });

interface OutputFile {
  anchor: string;
  bytes: Buffer;
  path: string;
  previous: Effect.Success<ReturnType<typeof snapshot>>;
}

const publish = ({ anchor, bytes, path, previous }: OutputFile, written: string[]) =>
  Effect.gen(function* () {
    const directory = dirname(path);
    yield* directoryPath(anchor, directory);
    yield* tryFileSystem(() => mkdir(directory, { recursive: true }));
    yield* directoryPath(anchor, directory);
    const stage = join(directory, `.uncutsql-${randomUUID()}.tmp`);
    const handle = yield* tryFileSystem(() =>
      open(
        stage,
        "wx",
        previous?.info.mode === undefined ? 0o666 : Number(previous.info.mode & 0o777n),
      ),
    );
    yield* Effect.gen(function* () {
      yield* tryFileSystem(async () => {
        await handle.writeFile(bytes);
        await handle.sync();
      }).pipe(Effect.onExit(() => tryFileSystem(() => handle.close())));
      yield* directoryPath(anchor, directory);
      if (previous) {
        const current = yield* snapshot(path);
        if (
          !current ||
          current.info.dev !== previous.info.dev ||
          current.info.ino !== previous.info.ino ||
          current.info.ctimeNs !== previous.info.ctimeNs ||
          !current.bytes.equals(previous.bytes)
        ) {
          return yield* refuse(`Output changed since preflight: ${path}`);
        }
        yield* tryFileSystem(() => rename(stage, path));
      } else {
        // Publishing a new name must fail if another writer created it first.
        yield* tryFileSystem(() => link(stage, path));
      }
      written.push(path);
    }).pipe(
      Effect.onExit(() =>
        Effect.gen(function* () {
          if (yield* inspect(stage)) {
            yield* tryFileSystem(() => unlink(stage));
          }
        }),
      ),
    );
  });

export const publishCodegen = (
  outputs: readonly GeneratedOutput[],
  config: Settings,
  check: boolean,
  cwd = process.cwd(),
) =>
  Effect.gen(function* () {
    const schemas = [
      config.schema,
      config.config.schema && resolve(config.directory, config.config.schema),
    ];
    const protectedFiles = new Set<string>();
    const schemaDirs: string[] = [];
    for (const file of [config.source?.path, config.decisions, ...schemas]) {
      if (!file || file === "-") {
        continue;
      }
      const path = yield* canonical(file);
      protectedFiles.add(pathKey(path));
      if (schemas.includes(file) && (yield* inspect(path))?.isDirectory()) {
        schemaDirs.push(pathKey(path));
      }
    }
    const migrationDirs = new Set<string>();
    for (const directory of [
      config.migrations,
      config.config.migrations
        ? resolve(config.directory, config.config.migrations)
        : resolve(cwd, "migrations"),
    ]) {
      if (directory) {
        migrationDirs.add(pathKey(yield* canonical(directory)));
      }
    }
    const files = new Map<string, OutputFile>();
    const directories = new Set<string>();
    for (const output of outputs) {
      const root = resolve(output.output);
      // Trust the physical project directory but check all components leading from it to the output.
      let common = resolve(config.directory);
      while (!within(common, root)) {
        const parent = dirname(common);
        if (parent === common) {
          // A configured output may be on a different Windows drive or UNC share.
          common = parse(root).root;
          break;
        }
        common = parent;
      }
      const anchor = yield* canonical(common);
      const physicalRoot = resolve(anchor, relative(common, root));
      for (const artifact of output.artifacts) {
        if (
          !Schema.is(artifactPathSchema)(artifact.path) ||
          (process.platform === "win32" &&
            artifact.path
              .split("/")
              .some(
                (part) =>
                  /[. ]$|[<>"|?*]|\p{Cc}/u.test(part) ||
                  /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
              ))
        ) {
          return yield* refuse(`Invalid artifact path: ${artifact.path}`);
        }
        const path = join(physicalRoot, artifact.path);
        const key = pathKey(path);
        if (
          protectedFiles.has(key) ||
          [...migrationDirs].some((dir) => within(dir, key) || within(key, dir)) ||
          schemaDirs.some((dir) => within(dir, key) && key.endsWith(".uncut.sql"))
        ) {
          return yield* refuse(`Protected input or migration location: ${path}`);
        }
        if (files.has(key) || directories.has(key)) {
          return yield* refuse(`Conflicting artifact destinations: ${path}`);
        }
        for (let dir = dirname(key); dir !== dirname(dir); dir = dirname(dir)) {
          if (files.has(dir) || (protectedFiles.has(dir) && !schemaDirs.includes(dir))) {
            return yield* refuse(`File used as an output directory: ${dir}`);
          }
          directories.add(dir);
        }
        yield* directoryPath(anchor, dirname(path));
        const bytes = Buffer.from(artifact.content);
        if (!hasHeader(bytes)) {
          return yield* refuse(
            `Generator ${output.generator} must include the UncutSQL ownership header in ${path}`,
          );
        }
        files.set(key, { anchor, bytes, path, previous: yield* snapshot(path) });
      }
    }
    const changed = [...files.values()].filter((file) => !file.previous?.bytes.equals(file.bytes));
    if (check && changed.length) {
      return yield* refuse(
        changed
          .map((file) => `${file.previous ? "Changed" : "Missing"} generated file: ${file.path}`)
          .join("\n"),
      );
    }
    const written: string[] = [];
    yield* Effect.forEach(changed, (file) => publish(file, written), { discard: true }).pipe(
      Effect.mapError((error) => {
        const pending = changed.slice(written.length).map((file) => file.path);
        return new FileSystemError({
          cause: error,
          message: `${error.message}\nWritten: ${JSON.stringify(written)}\nPending: ${JSON.stringify(pending)}`,
        });
      }),
    );
  }).pipe(
    Effect.mapError(
      (error) => new CodegenError({ cause: error, code: "codegen-output", message: error.message }),
    ),
  );
