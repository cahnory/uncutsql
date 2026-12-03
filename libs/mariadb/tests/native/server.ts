// Native MariaDB server for tests only (ADR 0012, Decision 2). It supplies the MariaDB distribution
// record to the MySQL-family harness: the official binary tarball on linux-x64, and on darwin-arm64,
// for which MariaDB publishes no binary, a build of the official source tarball. Both are pinned by
// the SHA-256 of the official artifact. `src/` never imports this file or `mysql2`.
import { copyFile, cp, mkdir } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";

import { downloader, nativeTesting, runCommand } from "@uncutsql/mysql/native-testing";
import type { Distribution, SourceBuild } from "@uncutsql/mysql/native-testing";

export type {
  Cluster,
  DownloadOptions,
  NativeServer,
  ServerConfig,
} from "@uncutsql/mysql/native-testing";

/** The pinned release (ADR 0012, Decision 1). */
export const pinnedVersion = "12.3.4";

/** The `VERSION()` of the pinned build, on every platform. */
export const serverVersion = "12.3.4-MariaDB";

export const archiveBaseUrl = `https://archive.mariadb.org/mariadb-${pinnedVersion}/`;

/**
 * The CMake cache of the darwin-arm64 build: the server only, bundled wolfSSL, zlib, PCRE2 and
 * fmt, no optional storage engine or plugin with an external dependency, and no library from
 * Homebrew, MacPorts or `/usr/local`. Connector/C, which CMake always configures, then finds no
 * OpenSSL and is not built: only the targets the server tree needs are.
 */
export const buildOptions: readonly string[] = [
  "-DCMAKE_BUILD_TYPE=RelWithDebInfo",
  "-DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew;/opt/local;/usr/local",
  "-DPKG_CONFIG_EXECUTABLE=/usr/bin/false",
  "-DWITH_SSL=bundled",
  "-DCONC_WITH_SSL=OPENSSL",
  "-DWITH_ZLIB=bundled",
  "-DWITH_PCRE=bundled",
  "-DWITH_LIBFMT=bundled",
  "-DWITH_UNIT_TESTS=OFF",
  "-DWITH_EMBEDDED_SERVER=OFF",
  "-DWITH_WSREP=OFF",
  "-DWITH_MARIABACKUP=OFF",
  "-DWITH_SYSTEMD=no",
  "-DWITH_NUMA=NO",
  "-DWITH_JEMALLOC=no",
  ...["LZ4", "LZO", "SNAPPY", "BZIP2", "LZMA"].flatMap((codec) => [
    `-DWITH_INNODB_${codec}=OFF`,
    `-DPLUGIN_PROVIDER_${codec}=NO`,
  ]),
  ...[
    "ROCKSDB",
    "MROONGA",
    "SPIDER",
    "CONNECT",
    "COLUMNSTORE",
    "DUCKDB",
    "OQGRAPH",
    "SPHINX",
    "S3",
    "VIDEX",
    "FEDERATED",
    "FEDERATEDX",
    "ARCHIVE",
    "BLACKHOLE",
    "AUTH_GSSAPI",
    "AUTH_PAM",
    "HASHICORP_KEY_MANAGEMENT",
    "AWS_KEY_MANAGEMENT",
    "HANDLERSOCKET",
    "CRACKLIB_PASSWORD_CHECK",
  ].map((plugin) => `-DPLUGIN_${plugin}=NO`),
];

/** The build targets the server tree needs: the server, the two helpers of `mariadb-install-db`, and the error messages. */
export const buildTargets: readonly string[] = [
  "mariadbd",
  "my_print_defaults",
  "resolveip",
  "GenError",
];

/** The bootstrap scripts of `mariadb-install-db`, which CMake writes into `<build>/scripts`. */
const bootstrapScripts = [
  "fill_help_tables.sql",
  "maria_add_gis_sp_bootstrap.sql",
  "mariadb_performance_tables.sql",
  "mariadb_sys_schema.sql",
  "mariadb_system_tables.sql",
  "mariadb_system_tables_data.sql",
];

/**
 * Configures and builds `buildTargets`, then assembles the layout of the binary tarball: `bin/`,
 * `scripts/mariadb-install-db`, `share/` and an empty `lib/plugin/`. The error carries the last
 * lines of the build output.
 */
export const buildFromSource: SourceBuild = async ({ source, target, work }) => {
  const build = join(work, "cmake");
  const log: string[] = [];
  try {
    await runCommand("cmake", ["-S", source, "-B", build, ...buildOptions], log);
    await runCommand(
      "cmake",
      ["--build", build, "--parallel", String(availableParallelism()), "--target", ...buildTargets],
      log,
    );
  } catch (cause) {
    const detail = log.slice(-20).join("\n");
    throw new Error(
      `${cause instanceof Error ? cause.message : String(cause)}${detail === "" ? "" : `\n${detail}`}`,
      { cause },
    );
  }
  for (const directory of ["bin", "scripts", join("share", "english"), join("lib", "plugin")]) {
    await mkdir(join(target, directory), { recursive: true });
  }
  await copyFile(join(build, "sql", "mariadbd"), join(target, "bin", "mariadbd"));
  for (const helper of ["my_print_defaults", "resolveip"]) {
    await copyFile(join(build, "extra", helper), join(target, "bin", helper));
  }
  await copyFile(
    join(build, "scripts", "mariadb-install-db"),
    join(target, "scripts", "mariadb-install-db"),
  );
  await copyFile(
    join(build, "sql", "share", "english", "errmsg.sys"),
    join(target, "share", "english", "errmsg.sys"),
  );
  await cp(join(source, "sql", "share", "charsets"), join(target, "share", "charsets"), {
    recursive: true,
  });
  for (const script of bootstrapScripts) {
    await copyFile(join(build, "scripts", script), join(target, "share", script));
  }
  await copyFile(
    join(source, "scripts", "mariadb_test_db.sql"),
    join(target, "share", "mariadb_test_db.sql"),
  );
};

/** The remedy shared by every downloader, build and server failure. */
export const remedy = [
  "Remedy: the first native run downloads the pinned MariaDB archive from archive.mariadb.org and",
  "needs network access. On darwin-arm64 it then builds the server from source, which needs the",
  "Xcode command-line tools and CMake 3.15 or later (`xcode-select --install`, then CMake from",
  "cmake.org or a package manager). Without them, or on a platform without a pinned archive, set",
  `UNCUTSQL_MARIADB_URL=mariadb://user[:password]@host[:port] to a MariaDB ${pinnedVersion} server`,
  "dedicated to tests, or UNCUTSQL_MARIADB=off to skip the native tests.",
].join("\n");

/**
 * The MariaDB record. Each SHA-256 is computed from the official HTTPS download and matches the
 * checksum MariaDB publishes beside it.
 */
export const mariadb: Distribution = {
  archiveBaseUrl,
  archives: {
    // Source tarball, 231,906,229 bytes; MariaDB publishes no macOS binary.
    "darwin-arm64": {
      baseUrl: `${archiveBaseUrl}source/`,
      build: buildFromSource,
      file: `mariadb-${pinnedVersion}.tar.gz`,
      sha256: "75aae4d48df905734e24a85b955bbcdc43f4b122b450bc4ad2bc92f5d1ac578d",
    },
    // Binary tarball, 456,123,358 bytes.
    "linux-x64": {
      baseUrl: `${archiveBaseUrl}bintar-linux-systemd-x86_64/`,
      file: `mariadb-${pinnedVersion}-linux-systemd-x86_64.tar.gz`,
      sha256: "26868ab54e3fffa822ffe433537e9c6dde0bdaa45f45a83ef43bd72e29b58baa",
    },
  },
  cacheName: "uncutsql-mariadb",
  env: { off: "UNCUTSQL_MARIADB", url: "UNCUTSQL_MARIADB_URL" },
  // A starting server removes the `#sql*` files of its tmpdir, so concurrent bootstraps sharing
  // `os.tmpdir()` can delete each other's temporary tables: each uses its own directory.
  initialize: ({ basedir, datadir, directory }) => ({
    args: [
      "--no-defaults",
      "--auth-root-authentication-method=normal",
      `--basedir=${basedir}`,
      `--datadir=${datadir}`,
      `--tmpdir=${directory}`,
    ],
    command: join(basedir, "scripts", "mariadb-install-db"),
  }),
  name: "MariaDB",
  remedy,
  serverBinary: "bin/mariadbd",
  serverVersion,
  start: ({ basedir, datadir, directory, logFile, pidFile, socket }) => ({
    args: [
      "--no-defaults",
      `--basedir=${basedir}`,
      `--datadir=${datadir}`,
      `--lc-messages-dir=${join(basedir, "share")}`,
      `--plugin-dir=${join(basedir, "lib", "plugin")}`,
      "--skip-networking",
      // Without a configured certificate, MariaDB generates an RSA key at every start: seconds of
      // CPU, and past the startup timeout under load. The server listens on a Unix socket only.
      "--skip-ssl",
      `--socket=${socket}`,
      `--pid-file=${pidFile}`,
      `--tmpdir=${directory}`,
      `--log-error=${logFile}`,
    ],
    command: join(basedir, "bin", "mariadbd"),
  }),
  urlScheme: "mariadb",
  version: pinnedVersion,
};

export const { cacheDirectory, cacheRoot, ensureServer } = downloader(mariadb);

export const {
  externalCluster,
  nativeServer,
  offReason,
  resolveServerConfig,
  serverUnavailable,
  startEmbedded,
} = nativeTesting(mariadb);
