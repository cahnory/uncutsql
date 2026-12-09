#!/usr/bin/env node
// Turns on Node.js's compile cache (in the OS temporary directory) before loading the CLI, so later
// runs reuse the compiled modules and start faster. A module is compiled when it is imported, so
// the CLI is imported only after: a static import would load it first.
import { enableCompileCache } from "node:module";

enableCompileCache();
await import("./main.ts");
