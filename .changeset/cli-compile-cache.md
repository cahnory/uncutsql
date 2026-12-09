---
"@uncutsql/cli": patch
---

The CLI starts faster from its second run: it turns on Node.js's compile cache, kept in the system's temporary directory. Set `NODE_DISABLE_COMPILE_CACHE=1` to turn it off.
