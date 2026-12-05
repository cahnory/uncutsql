// node scripts/fetch-native-servers.ts: downloads the pinned MySQL and MariaDB servers of the native
// tests into their cache directories, without running any test. CI runs it on main when the check is
// skipped and the servers are not cached yet, so that pull requests, which can read main's cache but
// not each other's, find them there.
import { ensureServer as ensureMariadb } from "../libs/mariadb/tests/native/server.ts";
import { ensureServer as ensureMysql } from "../libs/mysql/tests/native/download.ts";

for (const [name, ensureServer] of [
  ["MySQL", ensureMysql],
  ["MariaDB", ensureMariadb],
] as const) {
  console.log(`${name}: ${await ensureServer()}`);
}
