import { createHash } from "node:crypto";
import { lstat, mkdir, open, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

import type { ExtractedPart } from "@uncutsql/core";

import { writeNew } from "./generate.ts";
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
const makeDirectories = async (root: string, directory: string, created: string[]) => {
  let path = root;
  for (const segment of relative(root, directory).split(sep).filter(Boolean)) {
    path = join(path, segment);
    try {
      await mkdir(path);
      created.push(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
};

const inspect = (path: string) =>
  lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error;
    }
    return undefined;
  });

export async function writeExtractedSchema(
  target: string,
  destination: string,
  parts: readonly ExtractedPart[],
) {
  const entry = await inspect(destination);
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
  await mkdir(directory, { recursive: true });
  const lockPath = join(directory, ".uncutsql-extract.lock");
  await mkdir(lockPath);
  const created: string[] = [];
  const createdDirectories: string[] = [];
  try {
    const existing = multipart ? await schemaFiles(resolve(destination)) : [];
    const starter = multipart ? join(destination, "schema.uncut.sql") : destination;
    const starterInfo = await inspect(starter);
    if (
      existing.some((path) => path !== resolve(starter)) ||
      (starterInfo && (!starterInfo.isFile() || starterInfo.size))
    ) {
      throw new Error(`Refusing to overwrite existing schema at ${destination}`);
    }
    if (starterInfo) {
      const source = await stat(target).catch(() => undefined);
      if (source && source.dev === starterInfo.dev && source.ino === starterInfo.ino) {
        throw new Error(`Schema destination refers to the source database: ${starter}`);
      }
    }
    // Write new parts first so a failed export preserves the empty starter from init.
    for (const file of files) {
      if (file.path !== starter || !starterInfo) {
        await makeDirectories(directory, dirname(file.path), createdDirectories);
        await writeNew(file.path, file.sql);
        created.push(file.path);
      }
    }
    if (starterInfo) {
      const contents = files.find((file) => file.path === starter)?.sql;
      if (contents === undefined) {
        await unlink(starter);
      } else {
        const handle = await open(starter, "r+");
        try {
          await handle.writeFile(contents);
        } catch (error) {
          await handle.truncate(0);
          throw error;
        } finally {
          await handle.close();
        }
      }
    }
  } catch (error) {
    await Promise.all(created.map((path) => unlink(path)));
    for (const path of createdDirectories.reverse()) {
      await rmdir(path);
    }
    throw error;
  } finally {
    await rmdir(lockPath);
  }
}
