---
'@asenajs/hono-adapter': patch
---

Requests are handled with less work per request. Routes with one middleware, one validator or a route contract run as a single Hono handler, small static files are read without a stream, and JSON validation skips the `Content-Type` parsing for plain `application/json`. Responses are unchanged, except that a middleware which calls `next()` without awaiting or returning it now gets the handler's response instead of a 500 when the handler is slow.
