---
'@asenajs/hono-adapter': patch
---

The route log printed at startup orders controllers by name without `localeCompare`: upper case before lower case (`APIController` is now listed before `AccountController`), and letters outside ASCII after `z`. Only the order of the log lines changes.
