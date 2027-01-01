---
"@uncutsql/core": major
---

**Breaking:** `Dialect.managedSchemaRules` (`ManagedSchemaRules`: the scope noun and the predefined catalog names) replaces `Dialect.supportsManagedSchemas`. `checkManagedScope` takes the managed names together with the rules.

Breaking: `LanguageService.name` takes an optional `previousNameKey`, the key of the name it replaces. A one-argument implementation stays valid.

`MissingObject` gains the missing index (`index`) and constraint identity (`constraint`, `constraintKind`) so that diagnostics name the object a statement refers to.

Exports the script helpers shared by the dialects: `space` (script lifetimes) and `scriptDiagnosticsFrame` (script diagnostics), with their types.
