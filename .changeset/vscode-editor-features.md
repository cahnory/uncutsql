---
"uncutsql-vscode": minor
---

Add editor features beyond parser errors and Outline:

- **Hover**: over a foreign key reference, the declaration it resolves to, with its file, line and source line. Over a table or column declaration, how many foreign key references point to it. Unresolved references show no hover.
- **Project diagnostics**: a warning on each foreign key reference to a table or column that no file declares, and an error on a table or column declared more than once in the project. While any project file has a syntax error, these project checks are suspended, and each open file says which file fails to parse.
- **Find references** (Shift+F12): lists the foreign key references to a table or column across the project. Uses in indexes, constraints, views and triggers are not listed yet.
- **Faster navigation**: Go to Definition, hover and references use an in-memory index of the project, kept current as you edit open files and as files change on disk. Nothing is stored between sessions.
