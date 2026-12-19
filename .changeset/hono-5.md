---
'@asenajs/hono-adapter': patch
---

The adapter works with Hono 5, which the `hono` peer range `>=4.12.9` already accepted.

- `context.routePattern` reports the matched route again. Hono 5 removed `req.matchedRoutes`, so the property was always `undefined`.
- `context.send(undefined, status)` answers with an empty JSON body on both Hono majors. Hono 5 throws for a value that is not JSON serializable, which turned the response into a 500 whenever a status other than 200 or `headers` was passed.
