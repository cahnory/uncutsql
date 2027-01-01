// `node src/validate.ts <sqlite|postgresql|mysql> <catalog module>`: checks one catalog module
// (exporting one `Catalog` or one `Section[]`) while it is written. It reports catalog mistakes, runs
// every probe on the engine and prints which forms the dialect parses. MySQL also prints model
// outcomes. Exits 1 on any mistake or engine failure. It writes nothing.
import { resolve } from "node:path";

import { analyzeCatalog } from "./analyze.ts";
import type { Catalog, Section } from "./catalog.ts";
import { catalogProblems } from "./catalog.ts";
import { sqliteFailures } from "./sqlite-native.ts";

const [dialect, path] = process.argv.slice(2);
if (
  (dialect !== "sqlite" && dialect !== "postgresql" && dialect !== "mysql") ||
  path === undefined
) {
  process.stderr.write("Usage: node src/validate.ts <sqlite|postgresql|mysql> <catalog module>\n");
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
if (catalog.dialect !== dialect) {
  process.stderr.write(`catalog: expected dialect ${dialect}, got ${catalog.dialect}\n`);
  process.exit(1);
}

const problems = catalogProblems(catalog);
let failures: readonly string[] = [];
if (dialect === "sqlite") {
  failures = sqliteFailures(catalog);
} else if (dialect === "postgresql") {
  const { embeddedCheck } = await import("./postgresql-native.ts");
  failures = (await embeddedCheck(catalog, () => {})).failures;
} else {
  const { embeddedCheck } = await import("./mysql-native.ts");
  failures = (await embeddedCheck(catalog, () => {})).failures;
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
    if (dialect === "mysql") {
      process.stdout.write(`    model: ${result.model.map((probe) => probe.outcome).join(", ")}\n`);
    }
  }
}
process.stdout.write(`\n${forms} forms, ${probes} probes, ${parsed} parsed\n`);
for (const result of results.flatMap((section) => section.items)) {
  for (const [index, reject] of (result.item.rejects ?? []).entries()) {
    if (!result.refused[index]) {
      process.stdout.write(`rejection probe accepted by the dialect: ${reject.trim()}\n`);
    }
  }
}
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
