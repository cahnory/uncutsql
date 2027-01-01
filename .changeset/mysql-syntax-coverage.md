---
"@uncutsql/syntax-coverage": minor
"@uncutsql/mysql": minor
---

Adds the MySQL 8.4 catalog and syntax report to the private `@uncutsql/syntax-coverage` workspace, with Parsed and Modelled measures, rejection probes, native records and embedded MySQL validation with per-probe isolation.

Extends `@uncutsql/mysql`'s workspace test-harness `native-testing` source export with the MySQL-specific startup, datadir, restart and shutdown contracts used by that harness. This contract is versioned because workspace tests consume it; it is not added to `publishConfig.exports`, so no new npm API is implied. MySQL dialect parsing and migration behavior are unchanged.
