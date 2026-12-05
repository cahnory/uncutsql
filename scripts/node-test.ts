// node ../../scripts/node-test.ts <node --test arguments>: runs `node --test` with the given
// arguments, dropping `--test-global-setup` on a Node.js that does not have it (before 24). Packages
// whose global setup only shares a resource, such as the embedded PostgreSQL server, use it to keep
// running on the lowest Node.js they accept: each test process then starts its own.
import { spawnSync } from "node:child_process";

const supported = process.allowedNodeEnvironmentFlags.has("--test-global-setup");
const args = process.argv
  .slice(2)
  .filter((arg) => supported || !arg.startsWith("--test-global-setup"));
const result = spawnSync(process.execPath, ["--test", ...args], { stdio: "inherit" });
process.exit(result.status ?? 1);
