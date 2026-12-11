---
"@uncutsql/core": minor
---

Adds `replayProbe(dialect, setup, probe)`, which replays one statement list after a setup through a dialect's entry points and returns the diagnostics and data flows of the probe. The syntax coverage harness uses it; the CLI does not change.
