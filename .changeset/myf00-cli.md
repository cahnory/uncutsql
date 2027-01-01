---
"@uncutsql/cli": minor
---

`managedSchemas` is checked by the dialect's own rules when the dialect is loaded. A dialect without managed-schema rules refuses the list by name; a list that omits a name the dialect predefines is refused with the name it must include. The configuration schema no longer requires the list to contain `public`, since that rule now belongs to the dialect. A structural error in the list (not a list of unique nonempty names) is still reported before the dialect loads.
