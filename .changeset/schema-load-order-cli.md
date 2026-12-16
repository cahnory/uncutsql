---
"@uncutsql/cli": minor
---

A schema directory loads in dependency order: a file comes after the files that declare what its statements need, and path order decides among the others. Migrations are never reordered, and SQLite keeps path order. Two files that need each other are refused with the statement and file of each step, and every command that reads the directory refuses it the same way. `combineSchemaParts` takes an optional `paths` parameter to name the files in that message.
