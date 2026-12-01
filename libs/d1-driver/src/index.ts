// The Cloudflare D1 driver (ADR 0016 Decision 4). Slice 4: targets, the local transport and the
// statement splitter; the executor comes in slice 5.
export { D1ExecutionError } from "./error.ts";
export { splitScript } from "./script.ts";
export { defaultPersistDirectory, parseTarget, redactTarget } from "./target.ts";
export type { D1LocalTarget, D1RemoteTarget, D1Target } from "./target.ts";
