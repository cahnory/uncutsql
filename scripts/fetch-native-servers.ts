// node scripts/fetch-native-servers.ts: downloads the pinned MySQL and MariaDB servers of the native
// tests into their cache directories, in parallel, without running any test. CI runs it whenever
// the servers are not cached, so the test step's time is only the tests'. The tests download a
// missing server themselves, which is what happens locally.
import { ensureServer as ensureMariadb } from "../libs/mariadb/tests/native/server.ts";
import { ensureServer as ensureMysql } from "../libs/mysql/tests/native/download.ts";

const servers = [
  ["MySQL", ensureMysql],
  ["MariaDB", ensureMariadb],
] as const;

// One failed download still lets the other finish and be cached.
const results = await Promise.allSettled(
  servers.map(async ([name, ensureServer]) => console.log(`${name}: ${await ensureServer()}`)),
);
for (const result of results) {
  if (result.status === "rejected") {
    console.error(result.reason);
    process.exitCode = 1;
  }
}
