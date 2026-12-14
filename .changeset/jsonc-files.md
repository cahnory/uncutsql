---
"@uncutsql/cli": minor
---

JSON files the CLI reads may contain comments and trailing commas (JSONC): the configuration, `package.json`, plugin manifests and decision files. `.uncutsqlrc.jsonc` and `uncutsql.config.jsonc` are discovered. `init` keeps comments and layout when it updates a JSON configuration, and `--merge-decisions` keeps the comments of a decision file next to the questions they are written beside. Parse errors now name a line and column.
