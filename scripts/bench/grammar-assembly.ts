// Cost of building one SQLite grammar assembly (ADR 0002, DIA-02 gate G6: at most 10 ms median over 30 runs).
// Run with `node scripts/bench/grammar-assembly.ts [--runs N] [--warmup N]`.
// Importing the package already builds the default instance, so the measured calls run warm module code;
// each sample times one `sqliteGrammar()` call and nothing else.
import { arch, cpus, platform, release } from "node:os";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";

import { sqliteGrammar } from "../../libs/sqlite/src/index.ts";

const { values: options } = parseArgs({
  options: {
    runs: { default: "30", type: "string" },
    warmup: { default: "0", type: "string" },
  },
});
const integer = (name: keyof typeof options, min: number) => {
  const value = Number(options[name]);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`--${name} must be an integer >= ${min}`);
  }
  return value;
};
const runs = integer("runs", 1);
const warmup = integer("warmup", 0);

const quantile = (sorted: readonly number[], q: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;

for (let i = 0; i < warmup; i++) {
  sqliteGrammar();
}
const samples: number[] = [];
const built: unknown[] = [];
for (let r = 0; r < runs; r++) {
  const start = performance.now();
  const assembly = sqliteGrammar();
  samples.push(performance.now() - start);
  // Keep every assembly reachable so the engine cannot discard the work.
  built.push(assembly);
}
if (new Set(built).size !== runs) {
  throw new Error("each sqliteGrammar() call must build a distinct assembly");
}
samples.sort((a, b) => a - b);

const cpu = cpus();
console.log("# SQLite grammar assembly construction\n");
console.log(`- command: node scripts/bench/grammar-assembly.ts --runs ${runs} --warmup ${warmup}`);
console.log(`- node: ${process.version}`);
console.log(`- os: ${platform()} ${release()} ${arch()}`);
console.log(`- cpu: ${cpu[0]?.model ?? "unknown"} (${cpu.length} logical cores)`);
console.log(
  `- iterations: ${warmup} warm-up + ${runs} samples; one sqliteGrammar() call per sample`,
);
console.log("");
console.log("| Operation | Median ms | p95 ms | Min ms | Max ms |");
console.log("| --- | ---: | ---: | ---: | ---: |");
console.log(
  `| sqliteGrammar() | ${quantile(samples, 0.5).toFixed(3)} | ${quantile(samples, 0.95).toFixed(3)} | ` +
    `${(samples[0] ?? Number.NaN).toFixed(3)} | ${(samples.at(-1) ?? Number.NaN).toFixed(3)} |`,
);
