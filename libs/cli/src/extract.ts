import { createHash } from "node:crypto";
import { lstat, mkdir, open, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

import { Effect } from "effect";

import type { ExtractedPart } from "@uncutsql/core";

import { FileSystemError, hasCode, tryFileSystem } from "./file-system.ts";
import { writeNew } from "./publication.ts";
import { schemaFiles } from "./schema-files.ts";

const hashedStem = (name: string) => "~" + createHash("sha256").update(name).digest("hex");

const partStem = (name: string) => {
  const portable =
    /^[a-zA-Z0-9_-]{1,120}$/.test(name) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name);
  return portable ? name.toLowerCase() : hashedStem(name);
};

/** Each part's file, relative to the destination. The result depends only on the set of names. */
const partFilenames = (parts: readonly ExtractedPart[]) => {
  const paths = parts.map((part) => part.path ?? [part.name]);
  // Siblings of one kind: the segments below the same parent that are all files or all directories.
  const siblings = (path: readonly string[], index: number) =>
    JSON.stringify([index === path.length - 1, ...path.slice(0, index)]);
  const owners = new Map<string, Set<string>>();
  const key = (path: readonly string[], index: number) =>
    JSON.stringify([siblings(path, index), partStem(path[index]!)]);
  for (const path of paths) {
    path.forEach((name, index) => {
      const names = owners.get(key(path, index)) ?? new Set();
      owners.set(key(path, index), names.add(name));
    });
  }
  return paths.map(
    (path) =>
      join(
        ...path.map((name, index) =>
          owners.get(key(path, index))!.size > 1 ? hashedStem(name) : partStem(name),
        ),
      ) + ".uncut.sql",
  );
};

/** Creates the missing directories from `root` down to `directory`, recording each one. */
const makeDirectories = (root: string, directory: string, created: string[]) =>
  Effect.gen(function* () {
    let path = root;
    for (const segment of relative(root, directory).split(sep).filter(Boolean)) {
      const next = join(path, segment);
      path = next;
      const made = yield* tryFileSystem(() => mkdir(next)).pipe(
        Effect.as(true),
        Effect.catchIf(hasCode("EEXIST"), () => Effect.succeed(false)),
      );
      if (made) {
        created.push(next);
      }
    }
  });

const inspect = (path: string) =>
  tryFileSystem(() => lstat(path)).pipe(
    Effect.catchIf(hasCode("ENOENT"), () => Effect.succeed(undefined)),
  );

export const writeExtractedSchema = (
  target: string,
  destination: string,
  parts: readonly ExtractedPart[],
) =>
  Effect.gen(function* () {
    const entry = yield* inspect(destination);
    const multipart = entry?.isDirectory() ?? (!extname(destination) || destination.endsWith(sep));
    const names = partFilenames(parts);
    const files =
      multipart && parts.length
        ? parts.map((part, index) => ({ path: join(destination, names[index]!), sql: part.sql }))
        : [
            {
              path: multipart ? join(destination, "schema.uncut.sql") : destination,
              sql: parts.map((part) => part.sql).join("\n"),
            },
          ];
    const directory = multipart ? join(destination) : dirname(destination);
    yield* tryFileSystem(() => mkdir(directory, { recursive: true }));
    const lockPath = join(directory, ".uncutsql-extract.lock");
    yield* tryFileSystem(() => mkdir(lockPath));
    const created: string[] = [];
    const createdDirectories: string[] = [];
    yield* Effect.gen(function* () {
      const existing = multipart
        ? yield* tryFileSystem(() => schemaFiles(resolve(destination)))
        : [];
      const starter = multipart ? join(destination, "schema.uncut.sql") : destination;
      const starterInfo = yield* inspect(starter);
      if (
        existing.some((path) => path !== resolve(starter)) ||
        (starterInfo && (!starterInfo.isFile() || starterInfo.size))
      ) {
        return yield* new FileSystemError({
          message: `Refusing to overwrite existing schema at ${destination}`,
        });
      }
      if (starterInfo) {
        const source = yield* tryFileSystem(() => stat(target)).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (source && source.dev === starterInfo.dev && source.ino === starterInfo.ino) {
          return yield* new FileSystemError({
            message: `Schema destination refers to the source database: ${starter}`,
          });
        }
      }
      // Write new parts first so a failed export preserves the empty starter from init.
      for (const file of files) {
        if (file.path !== starter || !starterInfo) {
          yield* makeDirectories(directory, dirname(file.path), createdDirectories);
          yield* writeNew(file.path, file.sql);
          created.push(file.path);
        }
      }
      if (starterInfo) {
        const contents = files.find((file) => file.path === starter)?.sql;
        if (contents === undefined) {
          yield* tryFileSystem(() => unlink(starter));
        } else {
          yield* Effect.acquireUseRelease(
            tryFileSystem(() => open(starter, "r+")),
            (handle) =>
              tryFileSystem(() => handle.writeFile(contents)).pipe(
                Effect.catch((error) =>
                  tryFileSystem(() => handle.truncate(0)).pipe(Effect.andThen(Effect.fail(error))),
                ),
              ),
            (handle) => tryFileSystem(() => handle.close()),
          );
        }
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* Effect.all(
            created.map((path) => tryFileSystem(() => unlink(path))),
            { concurrency: "unbounded" },
          );
          for (const path of createdDirectories.toReversed()) {
            yield* tryFileSystem(() => rmdir(path));
          }
          return yield* error;
        }),
      ),
      Effect.onExit(() => tryFileSystem(() => rmdir(lockPath))),
    );
  });
