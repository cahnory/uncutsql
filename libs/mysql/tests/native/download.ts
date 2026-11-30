// Downloader of the pinned MySQL server for the native tests only (ADR 0009, Decision 7). It fetches
// the official "Compressed TAR Archive" over HTTPS, verifies its pinned SHA-256 before extraction,
// extracts it with the system `tar` and caches the tree outside the repository. `src/` never
// imports this file.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

/**
 * The pinned release (ADR 0009, Decision 1). It names the archive and the cache directory. The
 * archive SHA-256 in `pinnedArchives` is what pins the build.
 */
export const pinnedVersion = "8.4.13.1";

/**
 * The `VERSION()` of the pinned build. The official 8.4.13.1 hotfix build reports `VERSION()`
 * '8.4.13', so the version string cannot tell it apart from 8.4.13; the archive SHA-256 does.
 */
export const serverVersion = "8.4.13";

/** An official archive: its file name under `archiveBaseUrl` and its SHA-256. */
export interface PinnedArchive {
  readonly file: string;
  readonly sha256: string;
}

export const archiveBaseUrl = "https://cdn.mysql.com/Downloads/MySQL-8.4/";

/**
 * The pinned archive of each `${process.platform}-${process.arch}`. Each SHA-256 is computed from
 * the official HTTPS download and its MD5 cross-checked against the value published on
 * https://dev.mysql.com/downloads/mysql/ (ADR 0009, Decision 7). `darwin-arm64` is required.
 */
export const pinnedArchives: Readonly<Record<string, PinnedArchive>> = {
  // macOS 15 ARM "Compressed TAR Archive", 165,361,031 bytes, MD5 caf8e9207d6a99585448690cd3802599.
  "darwin-arm64": {
    file: "mysql-8.4.13.1-macos15-arm64.tar.gz",
    sha256: "037e10356421005ad693e62dba823912861f5949facfe7aeca56626d29e01b89",
  },
};

/** The `${platform}-${arch}` key of the running process. */
export const currentPlatform = (): string => `${process.platform}-${process.arch}`;

/** The cache root, outside the repository. */
export const cacheRoot = (): string => join(tmpdir(), "uncutsql-mysql");

/** The extracted tree of one platform: `<cacheRoot>/<pinnedVersion>-<platform>`. */
export const cacheDirectory = (platform: string = currentPlatform(), root = cacheRoot()): string =>
  join(root, `${pinnedVersion}-${platform}`);

/** The remedy shared by every downloader and server failure. */
export const remedy = [
  "Remedy: the first native run downloads the pinned MySQL archive from cdn.mysql.com and needs",
  "network access. Without it, or on a platform without a pinned archive, set",
  `UNCUTSQL_MYSQL_URL=mysql://user[:password]@host[:port] to a MySQL ${pinnedVersion} server dedicated`,
  "to tests, or UNCUTSQL_MYSQL=off to skip the native tests.",
].join("\n");

const failure = (message: string, cause?: unknown): Error =>
  new Error(`${message}\n${remedy}`, cause === undefined ? undefined : { cause });

export interface DownloadOptions {
  /** The archive table, `pinnedArchives` by default. */
  readonly archives?: Readonly<Record<string, PinnedArchive>>;
  /** The base URL of the archives, `archiveBaseUrl` by default. Must be `https:`. */
  readonly baseUrl?: string;
  /** The fetch implementation, the global `fetch` by default. */
  readonly fetch?: typeof fetch;
  /** The `${platform}-${arch}` key, the running process by default. */
  readonly platform?: string;
  /** The cache root, `cacheRoot()` by default. */
  readonly root?: string;
}

const runTar = (archive: string, into: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const output: string[] = [];
    const child = spawn("tar", ["-xf", archive, "-C", into], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => output.push(String(chunk)));
    child.stderr.on("data", (chunk) => output.push(String(chunk)));
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        const detail = output.join("").trim();
        reject(
          new Error(
            `tar exited with ${code === null ? `signal ${signal}` : `code ${code}`}${detail === "" ? "" : `: ${detail}`}`,
          ),
        );
      }
    });
  });

const isServerTree = (directory: string): boolean => existsSync(join(directory, "bin", "mysqld"));

/**
 * Returns the base directory of the pinned server for the platform, downloading, verifying and
 * extracting it on first use. A cached tree is reused without a network call. Every failure is an
 * error that carries the remedy.
 */
export const ensureServer = async (options: DownloadOptions = {}): Promise<string> => {
  const platform = options.platform ?? currentPlatform();
  const archive = (options.archives ?? pinnedArchives)[platform];
  if (archive === undefined) {
    throw failure(`No MySQL ${pinnedVersion} archive is pinned for platform ${platform}.`);
  }
  const root = options.root ?? cacheRoot();
  const target = cacheDirectory(platform, root);
  if (isServerTree(target)) {
    return target;
  }
  const url = new URL(archive.file, options.baseUrl ?? archiveBaseUrl);
  if (url.protocol !== "https:") {
    throw failure(`The MySQL archive URL must be https:, got ${url.href}.`);
  }
  await mkdir(root, { recursive: true });
  const work = await mkdtemp(join(root, ".download-"));
  try {
    const file = join(work, archive.file);
    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(url);
    } catch (cause) {
      throw failure(`Could not download ${url.href}: ${String(cause)}`, cause);
    }
    if (!response.ok || response.body === null) {
      throw failure(`Could not download ${url.href}: HTTP ${response.status}.`);
    }
    const hash = createHash("sha256");
    const hashing = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(response.body as WebReadableStream<Uint8Array>),
        hashing,
        createWriteStream(file),
      );
    } catch (cause) {
      throw failure(`Could not download ${url.href}: ${String(cause)}`, cause);
    }
    const sha256 = hash.digest("hex");
    if (sha256 !== archive.sha256) {
      await rm(file, { force: true });
      throw failure(
        `SHA-256 mismatch for ${archive.file}: expected ${archive.sha256}, got ${sha256}. The file was deleted.`,
      );
    }
    const staging = join(work, "staging");
    await mkdir(staging);
    try {
      await runTar(file, staging);
    } catch (cause) {
      throw failure(
        `Could not extract ${archive.file} with the system tar: ${String(cause)}`,
        cause,
      );
    }
    // The archive holds one top-level directory, `mysql-<version>-<platform>`.
    const entries = await readdir(staging);
    const extracted = entries.length === 1 ? join(staging, entries[0]!) : staging;
    if (!isServerTree(extracted)) {
      throw failure(`${archive.file} does not contain bin/mysqld.`);
    }
    try {
      await rename(extracted, target);
    } catch (cause) {
      // Another process renamed its own copy first.
      if (!isServerTree(target)) {
        throw failure(
          `Could not move the extracted server into ${target}: ${String(cause)}`,
          cause,
        );
      }
    }
    return target;
  } finally {
    await rm(work, { force: true, recursive: true });
  }
};
