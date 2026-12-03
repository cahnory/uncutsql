---
"@uncutsql/cli": major
---

`extract` accepts `--allow-omissions`. When a driver cannot extract some objects, it lists them and exits with status 1 without writing, unless the flag is set. `managedSchemas` is passed to the driver, and the success message no longer suggests `adopt` for drivers that lack it. This release needs drivers that implement the new `extract` result of `@uncutsql/core`, so upgrade them together.
