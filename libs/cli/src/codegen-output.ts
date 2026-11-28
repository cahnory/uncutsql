import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";

import { Effect, Schema } from "effect";

import { artifactPathSchema, CodegenError, generatedFileHeader } from "@uncutsql/core";

import type { GeneratedOutput } from "./codegen.ts";
import type { resolveConfig } from "./config.ts";

type Settings = Effect.Success<ReturnType<typeof resolveConfig>>;
const headers = [
  Buffer.from(generatedFileHeader + "\n"),
  Buffer.from(generatedFileHeader + "\r\n"),
];
const hasHeader = (bytes: Buffer) =>
  headers.some((header) => bytes.subarray(0, header.length).equals(header));
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const missing = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";
const inspect = async (path: string) => {
  try {
    return await lstat(path, { bigint: true });
  } catch (cause) {
    if (missing(cause)) {
      return undefined;
    }
    throw cause;
  }
};
const within = (root: string, file: string) =>
  file === root || file.startsWith(root.endsWith(sep) ? root : root + sep);
// Also detect aliases of prospective files on commonly case-insensitive platforms.
const pathKey = (path: string) =>
  process.platform === "darwin" || process.platform === "win32"
    ? path.normalize("NFC").toLowerCase()
    : path;

const canonical = async (path: string): Promise<string> => {
  try {
    return await realpath(path);
  } catch (cause) {
    if (!missing(cause) || (await inspect(path))) {
      throw cause;
    }
    return join(await canonical(dirname(path)), basename(path));
  }
};

const directoryPath = async (anchor: string, directory: string) => {
  if ((await realpath(anchor)) !== anchor) {
    throw new Error(`Output directory changed since preflight: ${anchor}`);
  }
  const parts = relative(anchor, directory).split(sep).filter(Boolean);
  let path = anchor;
  for (const part of parts) {
    path = join(path, part);
    const info = await inspect(path);
    if (info && !info.isDirectory()) {
      throw new Error(`Expected a directory without symlinks: ${path}`);
    }
  }
};

const snapshot = async (path: string) => {
  const info = await inspect(path);
  if (!info) {
    return undefined;
  }
  if (!info.isFile() || info.nlink !== 1n) {
    throw new Error(`Expected a regular generated file with one filesystem link: ${path}`);
  }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await handle.stat({ bigint: true });
    if (info.dev !== actual.dev || info.ino !== actual.ino || info.ctimeNs !== actual.ctimeNs) {
      throw new Error(`Output changed during inspection: ${path}`);
    }
    const bytes = await handle.readFile();
    if (!hasHeader(bytes)) {
      throw new Error(`Existing file lacks the UncutSQL ownership header: ${path}`);
    }
    return { bytes, info };
  } finally {
    await handle.close();
  }
};

interface OutputFile {
  anchor: string;
  bytes: Buffer;
  path: string;
  previous: Awaited<ReturnType<typeof snapshot>>;
}

const publish = async ({ anchor, bytes, path, previous }: OutputFile, written: string[]) => {
  const directory = dirname(path);
  await directoryPath(anchor, directory);
  await mkdir(directory, { recursive: true });
  await directoryPath(anchor, directory);
  const stage = join(directory, `.uncutsql-${randomUUID()}.tmp`);
  const handle = await open(
    stage,
    "wx",
    previous?.info.mode === undefined ? 0o666 : Number(previous.info.mode & 0o777n),
  );
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await directoryPath(anchor, directory);
    if (previous) {
      const current = await snapshot(path);
      if (
        !current ||
        current.info.dev !== previous.info.dev ||
        current.info.ino !== previous.info.ino ||
        current.info.ctimeNs !== previous.info.ctimeNs ||
        !current.bytes.equals(previous.bytes)
      ) {
        throw new Error(`Output changed since preflight: ${path}`);
      }
      await rename(stage, path);
    } else {
      // Publishing a new name must fail if another writer created it first.
      await link(stage, path);
    }
    written.push(path);
  } finally {
    if (await inspect(stage)) {
      await unlink(stage);
    }
  }
};

export const publishCodegen = (
  outputs: readonly GeneratedOutput[],
  config: Settings,
  check: boolean,
  cwd = process.cwd(),
) =>
  Effect.tryPromise({
    catch: (cause) => new CodegenError({ cause, code: "codegen-output", message: message(cause) }),
    try: async () => {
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
        const path = await canonical(file);
        protectedFiles.add(pathKey(path));
        if (schemas.includes(file) && (await inspect(path))?.isDirectory()) {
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
          migrationDirs.add(pathKey(await canonical(directory)));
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
        const anchor = await canonical(common);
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
            throw new Error(`Invalid artifact path: ${artifact.path}`);
          }
          const path = join(physicalRoot, artifact.path);
          const key = pathKey(path);
          if (
            protectedFiles.has(key) ||
            [...migrationDirs].some((dir) => within(dir, key) || within(key, dir)) ||
            schemaDirs.some((dir) => within(dir, key) && key.endsWith(".uncut.sql"))
          ) {
            throw new Error(`Protected input or migration location: ${path}`);
          }
          if (files.has(key) || directories.has(key)) {
            throw new Error(`Conflicting artifact destinations: ${path}`);
          }
          for (let dir = dirname(key); dir !== dirname(dir); dir = dirname(dir)) {
            if (files.has(dir) || (protectedFiles.has(dir) && !schemaDirs.includes(dir))) {
              throw new Error(`File used as an output directory: ${dir}`);
            }
            directories.add(dir);
          }
          await directoryPath(anchor, dirname(path));
          const bytes = Buffer.from(artifact.content);
          if (!hasHeader(bytes)) {
            throw new Error(
              `Generator ${output.generator} must include the UncutSQL ownership header in ${path}`,
            );
          }
          files.set(key, { anchor, bytes, path, previous: await snapshot(path) });
        }
      }
      const changed = [...files.values()].filter(
        (file) => !file.previous?.bytes.equals(file.bytes),
      );
      if (check && changed.length) {
        throw new Error(
          changed
            .map((file) => `${file.previous ? "Changed" : "Missing"} generated file: ${file.path}`)
            .join("\n"),
        );
      }
      const written: string[] = [];
      try {
        for (const file of changed) {
          await publish(file, written);
        }
      } catch (cause) {
        const pending = changed.slice(written.length).map((file) => file.path);
        throw new Error(
          `${message(cause)}\nWritten: ${JSON.stringify(written)}\nPending: ${JSON.stringify(pending)}`,
          { cause },
        );
      }
    },
  });
