---
"@uncutsql/mysql": minor
---

`finalize` and `generate` now check each authored write that may not fit its column against what MySQL does: writes the server keeps or refuses are accepted, and writes it may alter without an error are refused with the reason, instead of every such write being refused. A `TIMESTAMP` read into another type and a date-time literal without an offset written into a `TIMESTAMP` are now refused, as they read the session `time_zone`. So are a `YEAR` written into `CHAR` or `VARCHAR` and a `SET` written into one that orders the same members differently, unless the server keeps or refuses every value.

`generate` and `finalize` now print a cost preview for MySQL migrations: table copies and rebuilds, index builds, guard scans and the statements that block writes.
