// Slice 6 measurements of ADR 0014 Decision 7, run by hand (not by `pnpm check`):
//
//   node tests/measure.ts inspect [runs]                 inspection and fingerprint time per fixture
//   node tests/measure.ts spill <rows> <memory_limit> [threads]   rebuild larger than memory_limit
//
// `spill` opens a file with the driver's instance options (`enable_external_access = false`) and
// `memory_limit`, fills `t (id BIGINT PRIMARY KEY, label VARCHAR, payload VARCHAR)` with `rows`
// rows of about 220 bytes, then rebuilds it in one transaction as a rebuild script does, sorting
// the copy so that the insert must spill. A second connection samples `duckdb_temporary_files()`.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DuckDBInstance } from "@duckdb/node-api";
import type { DuckDBConnection } from "@duckdb/node-api";
import { Effect } from "effect";

import { schemas } from "@uncutsql/duckdb/conformance";

import { catalogFingerprint } from "../src/catalog.ts";
import { instanceOptions, withDatabase } from "../src/connection.ts";
import { inspectDatabase } from "../src/inspect.ts";

const median = (values: readonly number[]): number =>
  values.toSorted((left, right) => left - right)[Math.floor(values.length / 2)]!;

const elapsed = async (body: () => Promise<unknown>): Promise<number> => {
  const started = performance.now();
  await body();
  return performance.now() - started;
};

const withDirectory = async <A>(body: (directory: string) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), "uncutsql-duckdb-measure-"));
  try {
    return await body(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

const measureInspect = async (runs: number): Promise<void> => {
  for (const { file, text } of schemas) {
    const [inspect, fingerprint] = await withDirectory((directory) =>
      Effect.runPromise(
        withDatabase(join(directory, "m.duckdb"), {}, (connection) =>
          Effect.promise(async () => {
            await connection.run(text);
            const times: [number[], number[]] = [[], []];
            for (let run = 0; run < runs; run += 1) {
              times[0].push(await elapsed(() => Effect.runPromise(inspectDatabase(connection))));
              times[1].push(await elapsed(() => Effect.runPromise(catalogFingerprint(connection))));
            }
            return times.map(median);
          }),
        ),
      ),
    );
    console.log(
      `${file}: ${text.length} bytes, inspect ${inspect!.toFixed(1)} ms, fingerprint ${fingerprint!.toFixed(1)} ms (median of ${runs})`,
    );
  }
};

const measureSpill = (rows: number, memoryLimit: string, threads: string): Promise<void> =>
  withDirectory(async (directory) => {
    const path = join(directory, "spill.duckdb");
    const instance = await DuckDBInstance.create(path, {
      ...instanceOptions,
      memory_limit: memoryLimit,
      threads,
    });
    const connection = await instance.connect();
    const watcher = await instance.connect();
    const first = async (on: DuckDBConnection, sql: string) =>
      (await on.runAndReadAll(sql)).getRowObjectsJson()[0];
    try {
      const settings = (
        await connection.runAndReadAll(
          "SELECT name, value FROM duckdb_settings() WHERE name IN ('enable_external_access', 'memory_limit', 'temp_directory', 'threads') ORDER BY name",
        )
      ).getRowObjectsJson();
      const populate = await elapsed(async () => {
        await connection.run(
          "CREATE TABLE t (id BIGINT PRIMARY KEY, label VARCHAR NOT NULL, payload VARCHAR)",
        );
        await connection.run(
          `INSERT INTO t SELECT i, 'label-' || i, repeat('x', 200) || i FROM range(${rows}) r(i)`,
        );
        await connection.run("CHECKPOINT");
      });
      const fileBefore = statSync(path).size;
      let peakTemp = 0;
      let watching = true;
      const watch = (async () => {
        while (watching) {
          const row = await first(
            watcher,
            "SELECT coalesce(sum(size), 0)::BIGINT AS bytes FROM duckdb_temporary_files()",
          );
          peakTemp = Math.max(peakTemp, Number(row?.["bytes"]));
          await new Promise((done) => setTimeout(done, 5));
        }
      })();
      const rebuild = await elapsed(async () => {
        try {
          for (const sql of [
            "BEGIN",
            'CREATE TABLE "__uncutsql_copy_1" (id BIGINT PRIMARY KEY, label VARCHAR NOT NULL, payload VARCHAR, extra INTEGER)',
            'INSERT INTO "__uncutsql_copy_1" (id, label, payload) SELECT id, label, payload FROM t ORDER BY payload DESC',
            "DROP TABLE t",
            'ALTER TABLE "__uncutsql_copy_1" RENAME TO t',
            "COMMIT",
          ]) {
            await connection.run(sql);
          }
        } finally {
          watching = false;
          await watch;
        }
      });
      const count = await first(connection, "SELECT count(*)::BIGINT AS n FROM t");
      console.log(
        JSON.stringify({
          fileBytesAfter: statSync(path).size,
          fileBytesBefore: fileBefore,
          peakTempBytes: peakTemp,
          populateMs: Math.round(populate),
          rebuildMs: Math.round(rebuild),
          rows: count?.["n"],
          settings,
        }),
      );
    } finally {
      watcher.closeSync();
      connection.closeSync();
      instance.closeSync();
    }
  });

const [command, first, second, third] = process.argv.slice(2);
if (command === "inspect") {
  await measureInspect(Number(first ?? 50));
} else if (command === "spill") {
  await measureSpill(Number(first ?? 1_000_000), second ?? "64MB", third ?? "4");
} else {
  console.error(
    "usage: node tests/measure.ts inspect [runs] | spill <rows> <memory_limit> [threads]",
  );
  process.exitCode = 1;
}
