---
"@uncutsql/cli": major
---

`uncutsql verify` replays the migrations statically and compares the resulting schema with the lock. A statement that is not supported yet gives a warning.

Breaking: `verify` now needs a dialect. `verifyGenerated` takes the dialect and the parsed schema files, and returns `{ count, warning? }`.
