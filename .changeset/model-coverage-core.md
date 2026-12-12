---
"@uncutsql/core": minor
---

Adds `replayProbe(dialect, setup, probe)`, which replays one statement list after a setup through a dialect's entry points and returns the diagnostics and data flows of the probe; the optional `{ oneDocument: true }` replays setup and probe as one document for a setup that leaves a transaction open. The syntax coverage harness uses it; the CLI does not change.
