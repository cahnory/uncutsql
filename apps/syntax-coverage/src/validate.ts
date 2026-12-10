// `node src/validate.ts <sqlite|postgresql> <catalog module>`: checks one catalog module (exporting
// one `Catalog` or one `Section[]`) while it is written. It reports catalog mistakes, runs every probe on
// the engine (node:sqlite, or a PostgreSQL server as in `report --native`) and prints which forms
// the dialect parses. Exits 1 on any mistake or engine failure. It writes nothing.
import { resolve } from "node:path";

import { analyzeCatalog } from "./analyze.ts";
import type { Catalog, Section } from "./catalog.ts";
import { catalogProblems } from "./catalog.ts";
import { sqliteFailures } from "./sqlite-native.ts";

const [dialect, path] = process.argv.slice(2);
if ((dialect !== "sqlite" && dialect !== "postgresql") || path === undefined) {
  process.stderr.write("Usage: node src/validate.ts <sqlite|postgresql> <catalog module>\n");
  process.exit(2);
}
const exported = Object.values((await import(resolve(path))) as Record<string, unknown>);
const sections = exported.find(Array.isArray) as Section[] | undefined;
const catalog: Catalog = (exported.find((value) => !Array.isArray(value)) as
  | Catalog
  | undefined) ?? {
  dialect,
  engine: dialect,
  sections: sections ?? [],
};

const problems = catalogProblems(catalog);
let failures: readonly string[] = [];
if (dialect === "sqlite") {
  failures = sqliteFailures(catalog);
} else {
  const { resolveServerConfig, startEmbedded } =
    await import("@uncutsql/postgresql/native-testing");
  const { postgresqlCheck } = await import("./postgresql-native.ts");
  const config = resolveServerConfig(process.env);
  // Some probes change cluster-wide state (ALTER SYSTEM RESET ALL, ALTER ROLE CURRENT_USER), so
  // they only ever run on a throwaway embedded cluster, never on UNCUTSQL_POSTGRES_URL.
  if (config.kind !== "embedded") {
    process.stderr.write(
      `the PostgreSQL probes run only on the embedded server: ${config.kind === "off" ? config.reason : "unset UNCUTSQL_POSTGRES_URL"}\n`,
    );
    process.exit(1);
  }
  const cluster = await startEmbedded();
  try {
    failures = (await postgresqlCheck(cluster, catalog, () => {})).failures;
  } finally {
    await cluster.stop();
  }
}

const results = analyzeCatalog(catalog);
let forms = 0;
let probes = 0;
let parsed = 0;
for (const section of results) {
  process.stdout.write(`## ${section.title}\n`);
  for (const result of section.items) {
    forms++;
    probes += result.parsed.length;
    parsed += result.parsed.filter(Boolean).length;
    process.stdout.write(
      `  ${result.status.padEnd(7)} ${result.parsed.filter(Boolean).length}/${result.parsed.length}  ${result.item.form}\n`,
    );
  }
}
process.stdout.write(`\n${forms} forms, ${probes} probes, ${parsed} parsed\n`);
for (const problem of problems) {
  process.stderr.write(`catalog: ${problem}\n`);
}
for (const failure of failures) {
  process.stderr.write(`engine: ${failure}\n`);
}
process.stdout.write(
  `${problems.length} catalog mistakes, ${failures.length} probes failing on the engine\n`,
);
process.exit(problems.length + failures.length > 0 ? 1 : 0);
