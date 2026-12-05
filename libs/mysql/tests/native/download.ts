// Downloader of the pinned server for the native tests only (ADR 0009, Decision 7). It fetches an
// official archive over HTTPS, verifies its pinned SHA-256 before extraction, extracts it with the
// system `tar`, runs the archive's source build when it has one, and caches the server tree outside
// the repository. Everything that names a server lives in a `Distribution` record; `mysql` is the
// record of this package. `src/` never imports this file.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

import envPaths from "env-paths";

/** The directories of the build step of a source archive. */
export interface SourceBuildPaths {
  /** The extracted source tree. */
  readonly source: string;
  /** Where the step assembles the server tree. It does not exist yet. */
  readonly target: string;
  /** An empty scratch directory, deleted afterwards. */
  readonly work: string;
}

/**
 * The build step of a source archive: it builds `source` and assembles the server tree into `target`,
 * or rejects with the reason.
 */
export type SourceBuild = (paths: SourceBuildPaths) => Promise<void>;

/** An official archive: its file name under the base URL, its SHA-256, and its build step if any. */
export interface PinnedArchive {
  /** The directory URL of `file`, the distribution's `archiveBaseUrl` by default. Must be `https:`. */
  readonly baseUrl?: string;
  /** Present for a source archive: what turns the extracted sources into a server tree. */
  readonly build?: SourceBuild;
  readonly file: string;
  readonly sha256: string;
}

/** The paths of one embedded server, all inside its fresh temporary directory but `basedir`. */
export interface ServerPaths {
  /** The cached server tree. */
  readonly basedir: string;
  readonly datadir: string;
  readonly directory: string;
  readonly logFile: string;
  readonly pidFile: string;
  readonly socket: string;
}

/** A command line: an absolute executable and its arguments. */
export interface Command {
  readonly args: readonly string[];
  readonly command: string;
}

/** Everything the downloader and the embedded server need to know about one server distribution. */
export interface Distribution {
  /** The default directory URL of the archives. */
  readonly archiveBaseUrl: string;
  /** The pinned archive of each `${process.platform}-${process.arch}`. */
  readonly archives: Readonly<Record<string, PinnedArchive>>;
  /**
   * The cache root, in the user cache directory (`~/Library/Caches`, `$XDG_CACHE_HOME` or
   * `~/.cache`, `%LOCALAPPDATA%`), also the prefix of every server directory. Not `os.tmpdir()`:
   * macOS deletes old files there, which leaves a partial server tree.
   */
  readonly cacheName: string;
  /** The variable that disables the native tests with `off`, and the one that selects an external server. */
  readonly env: { readonly off: string; readonly url: string };
  /** Initializes `datadir`. */
  readonly initialize: (paths: ServerPaths) => Command;
  /** The display name in messages. */
  readonly name: string;
  /** The remedy shared by every downloader and server failure. */
  readonly remedy: string;
  /** The server binary, relative to the server tree. Its base name also names the socket, pid and log files. */
  readonly serverBinary: string;
  /** The `VERSION()` of the pinned build. */
  readonly serverVersion: string;
  /** Starts the server on `socket` only. */
  readonly start: (paths: ServerPaths) => Command;
  /** The scheme of the external server URL and of the driver target. */
  readonly urlScheme: string;
  /** The pinned release: it names the archives and the cache directory. */
  readonly version: string;
}

/** The `${platform}-${arch}` key of the running process. */
export const currentPlatform = (): string => `${process.platform}-${process.arch}`;

/**
 * Runs a command and records its output lines into `log`. It rejects with the exit code or signal.
 */
export const runCommand = (
  command: string,
  args: readonly string[],
  log: string[],
  options: { readonly cwd?: string } = {},
): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const record = (chunk: unknown) => log.push(...String(chunk).trimEnd().split("\n"));
    child.stdout.on("data", record);
    child.stderr.on("data", record);
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `${command} ${args.join(" ")} exited with ${code === null ? `signal ${signal}` : `code ${code}`}`,
            ),
          ),
    );
  });

export interface DownloadOptions {
  /** The archive table, the distribution's `archives` by default. */
  readonly archives?: Readonly<Record<string, PinnedArchive>>;
  /** The base URL of the archives, overriding the archive's and the distribution's. Must be `https:`. */
  readonly baseUrl?: string;
  /** The fetch implementation, the global `fetch` by default. */
  readonly fetch?: typeof fetch;
  /** The `${platform}-${arch}` key, the running process by default. */
  readonly platform?: string;
  /** The cache root, `cacheRoot()` by default. */
  readonly root?: string;
}

const runTar = async (archive: string, into: string): Promise<void> => {
  const output: string[] = [];
  try {
    await runCommand("tar", ["-xf", archive, "-C", into], output);
  } catch (cause) {
    const detail = output.join("\n").trim();
    const reason = String(cause instanceof Error ? cause.message : cause).replace(
      /^.* exited/,
      "tar exited",
    );
    throw new Error(`${reason}${detail === "" ? "" : `: ${detail}`}`, { cause });
  }
};

/** The downloader of one distribution. */
export interface Downloader {
  /** The server tree of one platform: `<cacheRoot>/<version>-<platform>`. */
  readonly cacheDirectory: (platform?: string, root?: string) => string;
  /** The cache root, outside the repository. */
  readonly cacheRoot: () => string;
  /**
   * Returns the server tree of the platform, downloading, verifying, extracting and building it on
   * first use. A cached tree is reused without a network call. Every failure is an error that
   * carries the remedy.
   */
  readonly ensureServer: (options?: DownloadOptions) => Promise<string>;
}

export const downloader = (distribution: Distribution): Downloader => {
  const { name, remedy, serverBinary, version } = distribution;
  const cacheRoot = (): string => envPaths(distribution.cacheName, { suffix: "" }).cache;
  const cacheDirectory = (platform: string = currentPlatform(), root = cacheRoot()): string =>
    join(root, `${version}-${platform}`);
  const failure = (message: string, cause?: unknown): Error =>
    new Error(`${message}\n${remedy}`, cause === undefined ? undefined : { cause });
  const isServerTree = (directory: string): boolean =>
    existsSync(join(directory, ...serverBinary.split("/")));

  const ensureServer = async (options: DownloadOptions = {}): Promise<string> => {
    const platform = options.platform ?? currentPlatform();
    const archive = (options.archives ?? distribution.archives)[platform];
    if (archive === undefined) {
      throw failure(`No ${name} ${version} archive is pinned for platform ${platform}.`);
    }
    const root = options.root ?? cacheRoot();
    const target = cacheDirectory(platform, root);
    if (isServerTree(target)) {
      return target;
    }
    const url = new URL(
      archive.file,
      options.baseUrl ?? archive.baseUrl ?? distribution.archiveBaseUrl,
    );
    if (url.protocol !== "https:") {
      throw failure(`The ${name} archive URL must be https:, got ${url.href}.`);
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
          `Could not extract ${archive.file} with the system tar: ${String(cause instanceof Error ? cause.message : cause)}`,
          cause,
        );
      }
      // The archive holds one top-level directory.
      const entries = await readdir(staging);
      let extracted = entries.length === 1 ? join(staging, entries[0]!) : staging;
      if (archive.build !== undefined) {
        await rm(file, { force: true });
        const built = join(work, "server");
        const scratch = join(work, "build");
        await mkdir(scratch);
        try {
          await archive.build({ source: extracted, target: built, work: scratch });
        } catch (cause) {
          throw failure(
            `Could not build ${name} ${version} from ${archive.file}: ${String(cause instanceof Error ? cause.message : cause)}`,
            cause,
          );
        }
        extracted = built;
      }
      if (!isServerTree(extracted)) {
        throw failure(
          archive.build === undefined
            ? `${archive.file} does not contain ${serverBinary}.`
            : `The build of ${archive.file} did not produce ${serverBinary}.`,
        );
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

  return { cacheDirectory, cacheRoot, ensureServer };
};

// ---------------------------------------------------------------------------
// The MySQL distribution (ADR 0009, Decisions 1 and 7).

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

export const archiveBaseUrl = "https://cdn.mysql.com/Downloads/MySQL-8.4/";

/**
 * The pinned archive of each `${process.platform}-${process.arch}`. Each SHA-256 is computed from
 * the official HTTPS download and its MD5 cross-checked against the value published on
 * https://dev.mysql.com/downloads/mysql/ (ADR 0009, Decision 7). `darwin-arm64` is required;
 * `linux-x64` runs the suite in CI.
 */
export const pinnedArchives: Readonly<Record<string, PinnedArchive>> = {
  // macOS 15 ARM "Compressed TAR Archive", 165,361,031 bytes, MD5 caf8e9207d6a99585448690cd3802599.
  "darwin-arm64": {
    file: "mysql-8.4.13.1-macos15-arm64.tar.gz",
    sha256: "037e10356421005ad693e62dba823912861f5949facfe7aeca56626d29e01b89",
  },
  // Linux Generic (glibc 2.28) x86 64-bit "Compressed TAR Archive", 834,301,444 bytes,
  // MD5 7387777c64717921ca9bf7639cdc974c. mysqld needs libaio.so.1 and libnuma.so.1.
  "linux-x64": {
    file: "mysql-8.4.13.1-linux-glibc2.28-x86_64.tar.xz",
    sha256: "cd7a682ff3a42d41783d7df26e820e290a1a9b832d263e0ec446ae96bc7eb03d",
  },
};

/** The remedy shared by every downloader and server failure. */
export const remedy = [
  "Remedy: the first native run downloads the pinned MySQL archive from cdn.mysql.com and needs",
  "network access. Without it, or on a platform without a pinned archive, set",
  `UNCUTSQL_MYSQL_URL=mysql://user[:password]@host[:port] to a MySQL ${pinnedVersion} server dedicated`,
  "to tests, or UNCUTSQL_MYSQL=off to skip the native tests.",
].join("\n");

/** The MySQL record: `--initialize-insecure`, then `mysqld` on a socket without TCP or X plugin. */
export const mysql: Distribution = {
  archiveBaseUrl,
  archives: pinnedArchives,
  cacheName: "uncutsql-mysql",
  env: { off: "UNCUTSQL_MYSQL", url: "UNCUTSQL_MYSQL_URL" },
  initialize: ({ basedir, datadir }) => ({
    args: [
      "--no-defaults",
      "--initialize-insecure",
      `--basedir=${basedir}`,
      `--datadir=${datadir}`,
    ],
    command: join(basedir, "bin", "mysqld"),
  }),
  name: "MySQL",
  remedy,
  serverBinary: "bin/mysqld",
  serverVersion,
  start: ({ basedir, datadir, directory, logFile, pidFile, socket }) => ({
    args: [
      "--no-defaults",
      `--basedir=${basedir}`,
      `--datadir=${datadir}`,
      "--skip-networking",
      "--mysqlx=OFF",
      `--socket=${socket}`,
      `--pid-file=${pidFile}`,
      `--tmpdir=${directory}`,
      `--log-error=${logFile}`,
    ],
    command: join(basedir, "bin", "mysqld"),
  }),
  urlScheme: "mysql",
  version: pinnedVersion,
};

export const { cacheDirectory, cacheRoot, ensureServer } = downloader(mysql);
