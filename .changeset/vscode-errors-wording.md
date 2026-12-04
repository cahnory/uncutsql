---
"uncutsql-vscode": patch
---

While a project file has a syntax error or a statement that cannot apply, project checks are still suspended and rename is still refused, as before. The messages now say the file "has errors" instead of "fails to parse".
