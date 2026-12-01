---
"uncutsql-vscode": minor
---

Add **Rename** (F2) for tables and columns in SQLite and PostgreSQL projects. It edits every declaration and reference across project files, open or closed, and quotes the new name when the dialect requires it. Rename is refused, naming the file, while a project file fails to parse or when a view, trigger, `CHECK`, `DEFAULT` or generated expression, or an index expression, contains the same name.
