# @asenajs/hono-adapter

## 5.3.3

### Patch Changes

- d33af2b: The route log printed at startup orders controllers by name without `localeCompare`: upper case before lower case (`APIController` is now listed before `AccountController`), and letters outside ASCII after `z`. Only the order of the log lines changes.

## 5.3.2

### Patch Changes

- 76756ac: Requests are handled with less work per request. Routes with one middleware, one validator or a route contract run as a single Hono handler, small static files are read without a stream, and JSON validation skips the `Content-Type` parsing for plain `application/json`. Responses are unchanged, except that a middleware which calls `next()` without awaiting or returning it now gets the handler's response instead of a 500 when the handler is slow.

## 5.3.1

### Patch Changes

- 1681002: The adapter works with Hono 5, which the `hono` peer range `>=4.12.9` already accepted.
  
  - `context.routePattern` reports the matched route again. Hono 5 removed `req.matchedRoutes`, so the property was always `undefined`.
  - `context.send(undefined, status)` answers with an empty JSON body on both Hono majors. Hono 5 throws for a value that is not JSON serializable, which turned the response into a 500 whenever a status other than 200 or `headers` was passed.

## 5.3.0

### Minor Changes

- c37588f: The package is type-checked with `strict: true`. `registerRoute()` accepts `null` or an omitted `staticServe` / `validator`, which the adapter already treated as absent; that parameter type is now exported as `HonoRouteParams` (a new public export, hence `minor`). Neither change affects runtime behaviour.

### Patch Changes

- 5d033e6: `createHonoAdapter()` creates a console logger when it is given none - no argument, options without `logger`, or `logger: undefined` - and returns it as the second element of the tuple. Options passed without a `logger` are applied to the adapter instead of being taken for the logger.
  
  `createHonoAdapter()` and `new HonoAdapter()` tell a logger from options the same way: a logger passed on its own (anything with an `info` method) is the logger the adapter uses, also when it has a `logger` field of its own. `createHonoAdapter(new AsenaLogger())` and `new HonoAdapter(new AsenaLogger())` use the `AsenaLogger` instead of the winston logger inside it, and the factory returns it.
  
  `getParam()` returns `''` for a parameter the route does not declare and for an optional parameter (`/:id?`) the request leaves out.
- 379bfb6: The `typescript` peer range now also accepts TypeScript 6 and 7 (`^5.8.2 || ^6.0.0 || ^7.0.0`). The lower bound is unchanged.
- 9a54035: A WebSocket route reached while the adapter has no server, such as after `start()` failed, is answered 404 like any request that cannot be upgraded, instead of failing with a `TypeError` and a 500.

## 5.2.0

### Minor Changes

- a63ad40: Under `asena console`, every HTTP request appears in the request inspector with its method, path, final status,
  duration and the chain it went through, including the steps only the adapter sees: its own 404, its own error response
  and legacy `validator:` schemas. A validation failure no `@Catch` or `onError` answered is credited to the validator
  that failed, not to the adapter. The adapter records nothing unless the console attached to the process; otherwise the
  server's `fetch` is `app.fetch` itself, which is always the case under `NODE_ENV=production`. While core has its
  devtools bus disabled, an attached adapter passes each request straight to `app.fetch` and records no step, its own
  404 and error response included. With several servers in one process, a request is reported as the server's that
  answered it.

### Patch Changes

- d59f268: A value thrown that is not an `Error` (`throw 'text'`, `throw 42`, `throw { code: 1 }`) from a route handler, a
  middleware or a validator reaches the application's error handling unchanged, as it does on ergenecore: the `@Catch()`
  catch-all first, then `ConfigService.onError`. With no handler, or when every handler declines, the adapter answers its
  default 500 JSON body and logs the value.

  A route handler may return any thenable, not only a `Promise`: the request is answered with the `Response` it resolves
  to, and a rejection takes the same error path as a throw.

  Accept `@asenajs/asena` 0.13 as a peer.

## 5.1.0

### Minor Changes

- eea56d2: A static route now owns its request. When the requested file does not exist, the request ends at the static route: the
  static `onNotFound` hook runs (if any), then the application's `onNotFound` answers, or the default 404
  `{"error":"Not Found"}` when there is none - as on ergenecore. Before, Hono's `serveStatic` passed the miss on with
  `next()`, so another matching endpoint (for example a `@Get('/*')` catch-all) answered it. A request that is not under the
  static route still reaches that endpoint, and an existing file is served as before.

  Breaking for an application that relied on that fall-through: a missing file under a static route no longer reaches a
  later `/*` handler. Migrate by marking the static serve's `onNotFound` with `@Override()`: the miss then continues to the
  static route's own controller method, which can answer it (for an SPA, return `index.html`), or use `rewriteRequestPath`
  as in the documented SPA example. This is a minor rather than a major because the documented static-serve contract already
  says a non-override miss answers 404; the fall-through was an undocumented Hono-only difference.

- 529279d: API routes now answer the trailing-slash form of their path: with the default options `GET /users/` reaches the
  `GET /users` route instead of returning 404, matching ergenecore. The `strict` option now defaults to `false`.

  Behaviour change: an application that relied on `/x/` answering 404 gets the route's response instead. Pass
  `strict: true` to `createHonoAdapter` / `new HonoAdapter` to keep the previous behaviour. An application that passes
  its own Hono `app` keeps that app's `strict` setting. HTML routes and the root route `/` are unaffected.

### Patch Changes

- bab6b2f: `context.getQueryAll(name)` now resolves `[]` for a query key that is not in the URL, and `context.getCookie(name)`
  resolves `false` for a missing cookie, signed or not - the types core declares (`string[]` and `string | false`).
  Both resolved `undefined` before. A signed cookie with a bad signature still resolves `false`.
- f64b565: `context.getBody()` resolves `{}` for an empty or whitespace-only request body (no body, `Content-Length: 0`, any or no
  `Content-Type`, any method) instead of rejecting with `HttpException(400)`, matching ergenecore. A non-empty body that is
  not valid JSON still rejects with `HttpException(400)`.
- 6181278: `context.getBody()` now rejects with core `HttpException(400)` (`{ error: 'Invalid JSON in request body', message }`)
  when the request body is not valid JSON. Previously the raw `SyntaxError` reached `onError` and, without one, the client
  got a 500 for its own malformed request. An `onError` that matched `SyntaxError` now receives the `HttpException`
  instead; `isHttpException(error)` and `error.status === 400` identify it, the same as on ergenecore.
- a8f8863: The `streamSSE` error callback now owns the stream output: when the handler throws, the client receives only what the
  callback writes. Previously Hono's helper appended its own `event: error` / `data: <message>` frame after the callback,
  so a client saw one frame more than the application wrote - including the error message the application may have
  chosen not to expose. Without an error callback nothing changes: the error is logged by Hono and the stream closes.
- eaabdfd: The `streamSSE` writer now reports `stream.aborted` and `stream.closed` live. Both were read once when the writer was
  built, so they stayed `false` for the whole stream: a long-lived SSE loop that checked `stream.aborted` kept running
  after the client disconnected, even though `onAbort` had fired. The `stream` and `streamText` writers already reported
  live state and are unchanged.
- 3723310: A static route now decodes an escaped request path once before serving it. A malformed escape (`%zz`, a lone `%`, a
  truncated UTF-8 sequence) rejects with core `HttpException(400)` (`{ error: 'Bad Request' }`) through the normal error
  path, and a decoded path that leaves the static root (`..%2f...`) answers `403 Forbidden` with a warning log, the same
  as on ergenecore. Previously both answered 404. Plain `../`, double-encoded and backslash spellings still answer 404,
  and no file outside the root is served.
- b1d87e5: A static route now serves an in-root file whose request path carries an escape Hono's `serveStatic` refuses, such as an
  encoded slash (`/static/sub%2Ffile.txt` serves `sub/file.txt`) or an encoded percent sign (`/static/100%25.txt` serves
  `100%.txt`), instead of answering 404, matching ergenecore. The path is decoded once and `rewriteRequestPath` runs once on
  the decoded path; `onFound` / `onNotFound` receive the joined file path. A malformed escape still answers 400 and a decoded
  path outside the root still answers 403.
- 68f2c87: `context.routePattern` now reports the endpoint that is handling the request: the first route endpoint at or after the
  handler Hono is running, instead of the first one Hono matched. On a static miss the static route answers, so the
  application's `onNotFound` and any middleware read the static route's pattern (e.g. `/assets/:file`), as on ergenecore.
- 9470094: A static route answers not-found for a request path whose decoded form carries a NUL byte (`/static/a%00.txt`) instead of
  answering 500 and logging an application error, matching ergenecore.
- ce62c94: A static route whose `onNotFound` hook is marked `@Override` now continues to the route's controller method when the
  file is missing: the hook runs once and the handler answers, the same as on ergenecore. Previously the request always
  fell through to the application's 404. Without `@Override` a missing file still answers the 404 and the handler is
  never called. The overriding hook still receives the raw Hono context, as before.
- 34079d0: `context.routePattern` is now `undefined` when no route matched the request. Previously a global middleware read its own
  catch-all pattern (`/*`, or an include pattern such as `/api/*`) on an unmatched path, so consumers like OTel route labels
  grouped every unknown path under it. On a matched request a global middleware now reads the declared route pattern
  (e.g. `/users/:id`) both before and after `next()`, instead of `/*` before it.
- b100d89: `start()` now waits for the WebSocket transport's `init()` before it resolves. Previously it resolved while a remote
  transport such as `RedisTransport` was still connecting, before every WebSocket service had its `server` assigned, and
  a failing `init()` surfaced as an unhandled rejection. A failing `init()` now rejects `start()`, so the application
  fails to boot instead of running without a working transport.

## 5.0.3

### Patch Changes

- cf23647: Error responses keep the `Set-Cookie` headers set earlier in the request, matching `@asenajs/ergenecore`. A
  middleware that re-issued a session cookie before a later `HttpException(403)` or an unhandled error no longer
  loses it. When an application `onError` returns its own `Response`, the request's cookies are merged in, and the
  response's own cookie wins over a request cookie with the same name, Domain and effective Path (an omitted Path
  resolves to the request's default-path, as browsers do).

## 5.0.2

### Patch Changes

- cdda706: `setValue` now rejects a wrong value for a key declared on `AsenaVariables` (including the built-in `authSession`). The untyped fallback overload no longer matches known keys, matching the core `AsenaContext` contract.

## 5.0.1

### Patch Changes

- 4d2e63e: `getQuery()` returns the same result as `c.req.query()` when a percent- or plus-encoded key earlier in the query string decodes to the requested name.

## 5.0.0

### Major Changes

- 3e2970c: **Breaking:** `RateLimiterMiddleware` identifies the client by the connecting peer address (`context.getRequestIp()`) instead of `X-Forwarded-For` / `CF-Connecting-IP`, which any client could set to get a fresh bucket per request. Behind a reverse proxy set the new `trustProxy` option (`true` for one proxy layer or a unix-socket listener, `string[]` of proxy addresses, or a predicate); the client is the rightmost `X-Forwarded-For` entry not written by a trusted proxy, so a forged left entry is never used. `CF-Connecting-IP` is no longer consulted (Cloudflare also appends to `X-Forwarded-For`; use a `keyGenerator` if you need it). Headers over 1024 characters are ignored. New `maxBuckets` (default 10000) bounds memory: the least recently seen client is evicted and starts with a full bucket.

  Two `trustProxy` misconfigurations put every client in one bucket: `true` behind two or more proxy layers (the outer proxy becomes the key; list every proxy instead), and a trusted peer that sends no usable `X-Forwarded-For` (the peer becomes the key; a warning is logged once).

### Minor Changes

- 055006e: Add `Context.define()` route contracts with typed, validated request inputs across JSON, forms,
  query strings, parameters, and headers. Add `validatorCache` for legacy validator factories and
  require `@asenajs/asena` 0.12.0 for the shared metadata and validation contract.
- 402b289: Route-level middlewares now run before the route's validator, so an auth or rate-limit middleware sees every request and an unauthenticated request never reaches validation. Global middlewares are unchanged. If a route middleware relied on the body having been validated first, it must validate itself now.

  The peer range for `@asenajs/asena` is widened to `^0.11.0 || ^0.12.0` so the adapter can be used with core 0.12.0, which ships the auth contract this ordering aligns with.

- 0c83280: Adds `WebSocketOriginMiddleware`: rejects a WebSocket handshake with 403 unless the `Origin` header is in `allowedOrigins` (list or predicate). Handshakes without an `Origin` are rejected too unless `allowMissingOrigin: true`. `CorsMiddleware` is not an origin policy — a disallowed origin still upgrades — so cookie-authenticated WebSockets need this middleware in front of their auth.

### Patch Changes

- 99e19f3: Faster request handling: static files are served through a Bun `serveStatic` wrapper that stats synchronously, request headers are read in one pass, and validated routes without a hook take fewer async steps.
- a2993ae: A WebSocket handshake ran every global middleware twice: once from the top-level `app.use()` registration and once more from the WebSocket route's own chain. It now runs them once, like HTTP routes — a global rate limiter charges one token per handshake, a global logger writes one line.

## 4.0.0

### Major Changes

- 5f0ef9a: Breaking: `setResponseHeader` now **replaces** the header value (it appended before); use the new `appendResponseHeader` to append while keeping existing values, which is what multi-valued headers such as `Vary` and `Link` need. `getQuery` is now typed `string | undefined` — `undefined` when the parameter is absent, `''` when present but empty (the runtime already behaved this way). `writeSSE` accepts a `comment` field, emitted as `: <line>` lines that are invisible to `EventSource` clients — use it for keep-alive pings (`stream.writeSSE({ comment: 'ping' })`); a message with neither `data` nor `comment` throws.

  `CorsMiddleware` now appends `Vary: Origin` through `appendResponseHeader` with an "already listed" guard, so an upstream `Vary: Accept-Encoding` survives instead of being clobbered, and `Origin` is never listed twice when the middleware runs more than once. A global and a route `RateLimiterMiddleware` on the same request no longer produce duplicated `X-RateLimit-*` headers: with replace semantics the innermost limiter's values win, each header appearing exactly once.

  Requires `@asenajs/asena` `^0.11.0` as the peer dependency and Bun 1.4. Core 0.10.x is outside the peer range.

## 3.2.0

### Minor Changes

- dd82fa5: `getParseBody()` now returns the schema's output when the route declares a `form` validator, matching what `getBody()` already does for `json`.

  `zValidator` collapses repeated form keys into arrays and applies coercions, then stores the result in `c.req.valid('form')` - which nothing read. `parseBody()` without options is last-value-wins, so a handler behind a `z.object({ tags: z.array(z.string()), age: z.coerce.number() })` schema received `{ tags: 'b', age: '25' }` instead of the validated shape. Routes without a form validator keep the raw `parseBody()` semantics.

## 3.1.0

### Minor Changes

- 834322a: `getBody()` returns validated data; CORS sets `Vary: Origin` and stops answering 403

  Three independent fixes, all found in one production application.

  **`getBody()` now returns the validator's output.** `zValidator` parsed the body into
  `c.req.valid('json')` and nothing on `AsenaContext` ever read it — `getBody()` re-read the raw JSON
  with `c.req.json()`. Since `z.object()` strips unknown keys rather than rejecting them, a route
  could declare a strict schema, pass validation, and still hand the handler every extra key the
  client attached. The common shape

  ```ts
  await this.repository.updateById(id, await context.getBody());
  ```

  was therefore a mass-assignment sink on every validated route, with a schema sitting next to it
  that looked like it prevented exactly that. Two live instances existed in the application this was
  found in: a room settings endpoint where `ownerId` and a plaintext `password` were writable, and a
  moderation endpoint where a user could set `status` on their own request and self-approve.

  Routes without a validator are unaffected. Only the body is swapped — `query`, `param` and `header`
  schemas still validate but their coerced output is not written back, which is now stated in the
  documentation rather than left to be discovered.

  **`CorsMiddleware` sets `Vary: Origin`.** For any `origin` config other than the literal `'*'` the
  allowed-origin header is computed from the request's own `Origin`, and nothing said so. A CDN or
  shared proxy in front of the API could hand one origin's `Access-Control-Allow-Origin` to a request
  from a different origin. The header is set on both the actual response and the preflight 204, and
  also when the origin is refused, because that response varies by `Origin` too.

  **A disallowed origin is served without CORS headers instead of `403`.** CORS is a policy the
  browser enforces on the user's behalf; the denial the spec describes is a response the browser
  refuses to expose, not a server-side rejection. The 403 additionally turned away non-browser callers
  that merely send an `Origin` header, which forced applications to register the middleware
  conditionally when CORS was already terminated at the ingress. If you relied on the 403 as access
  control, it was never one — put the check in a middleware or guard of your own.

  **Preflight responses keep headers set upstream.** The 204 was built from a fresh headers object, so
  anything an earlier middleware wrote through `setResponseHeader` was dropped from preflights alone
  while surviving every other method.

  **The default `BunLocalTransport` is written back to the adapter's field.** It was assigned to a
  local variable, so sockets — which are built from the field — got `undefined` while
  `AsenaWebSocketServer` got the default, and the framework's two broadcast paths disagreed about the
  sender in the default configuration. The shutdown path reads the same field, so the default was also
  never torn down.

  This half pairs with `@asenajs/asena` 0.10.1, which adds `publishRemote()` and makes
  `socket.publish()` exclude the sender whatever transport is configured. **The peer range moves to
  `^0.10.1`.** Writing the default transport back to the field is what makes the older core reachable:
  on 0.10.0 `AsenaSocket.publish()` has no `publishRemote` branch, so a set transport sends it down
  `transport.publish()` → `server.publish()` and the sender receives its own message — in the default
  configuration, not just for applications that configured a transport. The range is the only thing
  that can rule that combination out, so the adapter no longer claims to support it. The startup
  warning naming `publishRemote` stays for transports that are simply older than the contract.

### Patch Changes

- An **async** `onError` handler is now awaited

  3.0.0 stopped a handler that returns nothing from answering `200 OK` with Bun's
  `Welcome to Bun!` placeholder — but only for synchronous handlers. The guard it added was
  `if (customResponse)` on an un-awaited call, and an async handler returns a Promise, which is
  truthy however it resolves. Every `async onError` that declined therefore went straight back to
  the placeholder 200, which is the exact failure the guard was written to remove. The call is now
  awaited and matched on `instanceof Response`.

  `ErrorHandler` has always been typed `Response | Promise<Response>`, so the async form was part
  of the published contract, not an extension of it — and an `onError` that reaches a database or
  an audit service to classify the failure before answering is the shape the documentation
  recommends.

  A **rejecting** async handler is fixed by the same `await`. It previously escaped the `try` as an
  unhandled rejection, so the framework never answered and never logged; it now takes the same
  branch as a handler that throws synchronously — default 500, original error logged, nothing about
  either error echoed to the client.

  `@asenajs/ergenecore` awaits its handler and has never had this bug.

## 3.0.0

### Major Changes

- `hono` and `zod` are now peer dependencies

  The adapter's job is to offer a wrapper, not to supply the framework it wraps. Both libraries are
  part of the contract between this package and your application - `HTTPException` and `Context` come
  from hono, `ValidationService.json()` returns a zod schema, and all of them appear in the published
  `.d.ts` - so both must be the _same copy_ your application resolves. Declaring them as
  `dependencies` gave this package its own resolution slot, and that slot is a bug waiting for a
  lockfile to fill it.

  It did. A downstream application bumped `hono: ^4.12.9 -> ^4.12.32`, bun kept the adapter's
  already-satisfied copy nested under `@asenajs/hono-adapter/node_modules/hono`, and every deliberate
  400/403 thrown from `hono/http-exception` silently became a 500 while the API kept answering. 46/46
  of that app's tests stayed green. `brandHonoHttpException()` patches the prototype of the copy _this
  package_ resolved; a prototype patch cannot reach another copy's class. The split was not even
  semver-forced - `4.12.32` satisfied `^4.12.9` too. Only the extra resolution slot made it possible.

  ## Migration

  ```bash
  bun add hono zod
  rm -rf node_modules bun.lock && bun install
  ```

  The `rm -rf` is not optional when upgrading in place. A previous `bun install` has been observed to
  drop the nested copy from the lockfile while **leaving the directory on disk**, and two directories
  are two classes regardless of whether the versions match.

  | Package manager      | What you need to do                                                                                   |
  | :------------------- | :---------------------------------------------------------------------------------------------------- |
  | bun, npm 7+, pnpm 8+ | Peers auto-install, but declare them anyway - an undeclared peer disappears on the next clean install |
  | yarn 1               | **Required.** yarn 1 does not install peers, so without this the server fails at boot                 |

  ## Details
  - Requires **hono >= 4.12.9** and **zod ^4.3.6**. `flattenError` is a zod-v4 top-level export and is
    called at runtime, so zod 3 will not work.
  - `hono` is declared as a floor (`>=4.12.9`) rather than a caret, deliberately: a peer range that
    cannot be satisfied is the one remaining way to make npm or pnpm nest a second copy. A hono major
    mismatch instead shows up as a type error in your build, because this package's `.d.ts` references
    hono's types directly - which is loud, where a duplicate copy is silent.
  - `@hono/zod-validator` remains a regular dependency. You never import it, it declares no
    dependencies of its own, and its own hono/zod peers resolve to yours.
  - The adapter now writes a startup warning if it finds itself resolving a `hono` nested under
    `@asenajs/hono-adapter/node_modules/hono` - the one duplicate topology it can detect from the
    inside, and the one a stale directory leaves behind.
  - Nothing in the API changed.

### Minor Changes

- Answer `HttpException` from core, and derive the log level from the status the caller received

  Applications can now throw `HttpException` from `@asenajs/asena/adapter` - the same class, and the
  same throw, that works on `@asenajs/ergenecore`. Requires `@asenajs/asena` `>=0.9.2`; the peer
  range moves to `^0.9.2`.

  This package does **not** re-export it. It already exports hono's `HTTPException`, and two
  throwable, branded classes whose names differ by the case of two letters is a trap for
  autocomplete - only one of them is the portable one. Import `HttpException` from
  `@asenajs/asena/adapter` and `HTTPException` from here.

  **Hono's `HTTPException` is unaffected.** It is still exported, still branded, and still answered
  first - by `instanceof`, deliberately, so that it does not depend on the prototype patch having
  run. Everything `hono/basic-auth`, `hono/bearer-auth`, `hono/jwt` and hono's own validator throw
  keeps working exactly as before, and there are now end-to-end tests pinning that.

  Two fixes come with it:

  - **A branded exception from a second resolved copy answered 500.** `defaultErrorResponse` chose
    the response with `error instanceof HTTPException`, so anything branded but not an instance of
    _this_ copy of hono's class fell through to the generic 500 - which is precisely the failure the
    `HTTP_EXCEPTION` brand was introduced to prevent. It now checks the brand, and honours the
    status even when the exception carries no `getResponse()`. The body is withheld in that case:
    an exception the adapter does not recognise is not known to carry a message that is safe to
    send to the caller.

  - **The response and the log could disagree about the same request.** `logHandledError` derived
    its level by duck-typing a numeric `.status` off the error, independently of how the response
    was chosen. A plain `Error` carrying a stray `.status = 401` was answered 500 and logged at
    debug as a 4xx; a branded foreign exception was answered 500 and logged as whatever status it
    carried. Both now go through one `resolveErrorStatus`, so the logged status always equals the
    answered status - asserted as an invariant rather than a list of expected values, so the two
    cannot drift again.

## 2.0.0

### Major Changes

- Route middlewares no longer leak between sibling routes, plus a dedicated `onNotFound` hook

  ## Route middlewares were swapped between routes sharing a base path

  **This is a privilege-escalation class bug — upgrade if you use route-level `middlewares`.**

  The adapter hoisted "common" middlewares to a group-level `use('*')` and filtered them out of
  each individual route. Both steps compared middlewares with `mw.constructor.name`, but by the
  time a middleware reaches an adapter it is the plain `{ handle, override }` object
  `PrepareMiddlewareService` builds — so the name was `"Object"` for every one of them and the
  comparison was always true. Every route in a group ran the _first_ route's middlewares and had
  its own removed:

  ```typescript
  @Controller('/users')
  class UserController {
    @Get({ path: '/:id', middlewares: [ReadGuard] }) get(c) {}
    @Delete({ path: '/:id', middlewares: [AdminGuard] }) remove(c) {}
  }
  // DELETE /users/:id ran ReadGuard. AdminGuard never ran.
  ```

  It triggered whenever two or more routes shared a base path _and_ each carried at least one
  route-level middleware, and it was completely silent. The grouping optimisation is removed
  rather than repaired: measured over 100 routes it made no difference to throughput, and every
  route now registers with its own middlewares.

  ## Breaking: `onError` no longer sees unmatched routes

  They previously arrived as a synthetic error, so an application handler had to ask "was this
  actually an error?" on every call. Routing has its own hook now:

  ```typescript
  @Config()
  export class AppConfig extends ConfigService {
    public onNotFound(context: Context, request: NotFoundRequest) {
      return context.send({ title: 'Not Found', status: 404, instance: request.path }, 404);
    }
  }
  ```

  `NotFoundError` is removed. `request.path` and `request.method` match what ergenecore reports
  for the same request, so the same handler body works on either adapter.

  ## Breaking: a `@Page` path colliding with an API route now fails the boot

  HTML routes are handed to `Bun.serve({ routes })`, which Bun checks **before** falling through to
  Hono's `fetch` handler. A `@Page` registered on a path an HTTP route also serves therefore shadowed
  it silently: the request answered `200` with the page, the API route was unreachable, and it still
  appeared in the startup log as registered. The adapter now throws
  `HTML route collision at "<path>": path already registered as an API or WebSocket route.` — the
  same check, and the same message, `@asenajs/ergenecore` has always applied.

  ## Breaking: the default 404 is JSON, not `text/plain`

  Hono's built-in 404 answered `text/plain`, so the same application produced a different body
  depending on which adapter it ran under — the portability complaint that started this work. With
  no `onNotFound` declared the adapter now answers `{"error":"Not Found"}` with a 404, identical to
  ergenecore. The handler is registered unconditionally, so this holds even for an app with no
  config at all.

  ## Errors no longer flood the error log

  Errors were logged at `error` level with a full stack regardless of status, so ordinary
  validation and auth rejections filled the error stream. 5xx still logs at `error` with a stack;
  4xx logs at `debug` (falling back to `info` when the logger has none) without one. Pass
  `logErrors: false` to `createHonoAdapter` when your own handler already logs with a correlation
  id.

  ## Breaking: the framework's default log now fires exactly when its default response fires

  One rule, both adapters:

  |          | the hook answered | no hook, or it declined or threw                         |
  | -------- | ----------------- | -------------------------------------------------------- |
  | response | yours             | the framework's                                          |
  | log      | none              | 5xx `error` + stack · 4xx `debug` (→`info`) · 404 `info` |

  An `onError` that returns nothing, or throws, used to lose the original error entirely while the
  adapter answered its default — it is logged now. An `onError` that **does** answer no longer
  produces an adapter line: your handler owns the response, so it owns the record, with whatever
  correlation id you attach. There is no switch to force that line back on; `logErrors: false` only
  silences further.

  **An unmatched route is logged too**, at `info` — `Route not found:` with `{ path, method, status }`.
  It produced no output at any level before, which is the one class of traffic (bots, probes, a typo
  in a deployed client) an operator most needs to count. `info` rather than `warn` so a scanner
  walking `/wp-admin`, `/.env` and `/phpmyadmin` cannot fill the warning stream, and rather than
  `debug` because a 404 nobody can see is how a mistyped route survives to production. An
  application that declared `onNotFound` and answered from it gets no line, same rule.

  ## Breaking: one 500 body, matching ergenecore

  The adapter answered three different envelopes for the same failure: `text/plain` `Internal Server
Error` for an application with no config, `{"error":"Internal server error","message":"An unexpected
error occurred","timestamp":…}` when a handler declined or threw, and ergenecore answered a third.
  All of them are now `{"error":"Internal Server Error"}` with `Content-Type: application/json` —
  identical to `@asenajs/ergenecore`, the same portability decision already taken for the 404.

  ## Breaking: a validation failure travels one path, whoever answers it

  `handleValidationFailure` answered its own `{error, details, target}` 400 when the application had
  no `onError`, and threw a `ValidationError` otherwise. Returning a `Response` from inside the
  validator middleware means it never throws, so that 400 reached neither `onError` nor the log — the
  one 4xx an application could not see at any level. The branch is gone: the error is always thrown,
  and the envelope moved onto `ValidationError.getResponse()`, so the body no longer depends on
  whether an unrelated hook exists. An `onError` that declines used to get `HTTPException`'s bare
  `Validation failed` text and now gets the full envelope.

  **Breaking: an `onError` handler that returns nothing now falls back to the default 500.** The
  handler's return value was passed straight to Hono, which requires a `Response` — so returning
  `undefined`, the ordinary way to say _"not mine, use the default"_, made Bun answer **`200 OK`**
  with its `Welcome to Bun!` placeholder page. A failed request was reported to the client, and to
  every uptime monitor in front of it, as a success. `@asenajs/ergenecore` has always honoured that
  contract; this adapter now does too.

  **The fallback response no longer leaks the thrown message.** When the application's handler itself
  threw, the response body carried
  `process.env.NODE_ENV === 'production' ? 'An unexpected error occurred' : error.message` — and
  `error` there is the _original_ error, not the handler's failure. The gate was the wrong control:
  the leaking branch is the one `bun run`, `bun test` and every container that does not set the
  variable take, which made the unsafe path the default and the safe path the branch nobody exercised
  while developing. The generic string is now unconditional.

  **That logging now happens whether or not your application declares `onError`.** The handler was
  previously registered only when a config declared the hook, so an application with no `@Config` —
  or one declaring only `onNotFound` — answered a 500 and wrote nothing to the framework logger:
  Hono's built-in handler printed a bare stack to stderr with no path, method or status, `logErrors:
false` could not suppress it, and a 4xx produced no output at all.

  Hono's own `HTTPException` is now branded with `HTTP_EXCEPTION` when the adapter is
  constructed, so `isHttpException()` from `@asenajs/asena/adapter` recognises it. Without that,
  the documented `if (isHttpException(error)) … else 500` pattern answered **500 for every
  deliberate 401/403/404/429** on this adapter.

  ::: warning The brand does not cross two copies of `hono`
  It is installed on the `HTTPException.prototype` of the copy **this adapter** resolved, so an
  exception thrown from a second, separately-resolved copy of `hono` is not branded and
  `isHttpException()` answers `false` for it — exactly as `instanceof` would. Branding one
  prototype cannot reach another copy's class. The brand's job is to make `isHttpException()` work
  at all on this adapter in an ordinary single-copy install.

  `hono` is a regular **dependency** of this adapter, not a peer, so an application that also
  depends on `hono` directly can resolve a second copy — and that is the ordinary case, because
  `hono/http-exception` is where `HTTPException` is documented. **Import it from
  `@asenajs/hono-adapter` instead**, and you stay on the copy the adapter branded. Otherwise
  deduplicate `hono` in your lockfile.

  (`@asenajs/ergenecore` is unaffected: its `HttpException` carries the brand as an instance field
  under a registered symbol, which does survive across copies.)
  :::

  `ConfigService` declares its hooks (`onError`, `onNotFound`, `serveOptions`, `globalMiddlewares`,
  `transport`) through declaration merging. They stay optional, but an override with the wrong
  signature is now a compile error instead of a hook the framework silently never calls.

  Requires `@asenajs/asena` 0.9.0 or later.

## 1.7.0

### Minor Changes

- f4d0814: Validation failures now reach `ConfigService.onError`

  A failed request validation was answered inside the validator middleware with a hardcoded
  400 response. Because nothing was thrown, Hono's `app.onError` never fired and the handler
  Asena wires from your `@Config` class never saw it - so a `ZodError` branch in an
  `ExceptionMapper` was unreachable, and an application could not give validation errors the
  same response envelope as the rest of its API. This contradicted both the validation and
  the error-handling documentation.

  The adapter now throws `ValidationError` (exported from `@asenajs/hono-adapter`), which
  extends Hono's `HTTPException` with status **400** and carries `issues`, `target` and the
  original `ZodError` as `cause`. Match it with `isValidationError()` from
  `@asenajs/asena/adapter`.

  Because it extends `HTTPException`, an existing handler that branches on
  `instanceof HTTPException` and replies with `error.status` keeps answering 400 - adopting
  this does not turn validation failures into 500s. Check `isValidationError()` _before_ that
  branch if you want to reshape them.

  Applications that define no `onError` are unaffected: the previous
  `{ error, details, target }` envelope remains as the fallback.

  Also in this release:

  - A user-supplied `hook` no longer _replaces_ the default error handling. `hook || default`
    meant a hook added for logging or context enrichment silently changed that route's error
    contract to `@hono/zod-validator`'s raw output, so two routes in one application could
    answer the same class of error differently. The user hook now runs first and short-circuits
    only when it returns a `Response` (or `{ response }`), exactly as `zValidator` itself
    defines; otherwise the default handling continues.
  - `@hono/zod-validator` upgraded from `^0.4.3` to `^0.9.0`. The old range predates Zod 4:
    its declared peer was `zod@^3.19.1` against the installed Zod 4, and its shipped types
    referenced `ZodTypeDef`, which no longer exists - masked only by `skipLibCheck`. This
    raises the `hono` requirement to `>=4.11.2`.
  - Deprecated `ZodError.flatten()` replaced with `z.flattenError()`.

## 1.6.0

### Minor Changes

- fbed9cc: Support `AsenaStartOptions` in `HonoAdapter.start()`.

  `start()` now accepts the optional start options Asena 0.8 passes through, and binds to a **unix domain socket** when `unix` is set instead of a TCP port. Bun rejects `hostname` and `unix` together, so both `hostname` and `port` are dropped from the serve config in that mode, and the startup log reports `unix:<path>` rather than an `http://localhost:<port>` URL that would not be reachable.

  This is what makes `createTestApp({ dispatch: 'socket' })` from `@asenajs/asena/test` work: parallel test suites each get their own socket and can no longer collide on a random port.

  The parameter is optional, so existing calls are unaffected.

  Requires `@asenajs/asena` ≥ 0.8.0 (the `AsenaStartOptions` type).

## 1.5.1

### Patch Changes

- ### Features
  - **FrontendController Logging**: FrontendController routes are now logged in the controller summary with route counts, grouped by controller name and base path.
  - **Route Pattern**: Added `routePattern` getter to `HonoContextWrapper` that returns Hono's `req.routePath`, enabling OpenTelemetry and middleware to access matched route patterns.

  ### Fixes
  - **WebSocket Trailing Slash**: Fixed WebSocket connection failures caused by trailing slashes in namespace paths. Both `HonoAdapter` and `HonoWebsocketAdapter` now normalize paths by stripping trailing slashes.
  - **Server Stop**: `stop()` method now properly awaits server shutdown.

  ### Tests
  - Added FrontendController summary logging tests.
  - Added WebSocket trailing slash normalization test.

## 1.5.0

### Minor Changes

- 310b53f: ### Test Overhaul
  - Complete rewrite of test suites for HonoAdapter, HonoContextWrapper, HonoWebsocketAdapter, CorsMiddleware, and RateLimiterMiddleware
  - New test suites: Streaming, GlobalMiddlewareCors, createHonoAdapter, routePriority
  - Shared test helpers (`testHelpers.ts`) for consistent mock creation across tests
  - Significantly improved test coverage and reliability

  ### New Features
  - **Streaming support**: `stream()`, `streamSSE()`, and `streamText()` methods on context wrapper
  - **Route priority sorting**: Automatic route ordering by specificity (static > param > wildcard) to prevent route conflicts
  - **HTML route registration**: `registerHTMLRoute()` for FrontendController page serving via `Bun.serve()`
  - **Options-based constructor**: New `HonoAdapterOptions` interface for cleaner adapter initialization (legacy constructor still supported)
  - **Request IP extraction**: `getRequestIp()` method using Bun's native `requestIP()`
  - **Global middleware top-level registration**: Ensures CORS handles all requests including OPTIONS preflight
  - **Configurable Hono strict mode**: `strict` option in adapter options
  - **Graceful shutdown**: `stop()` method on adapter

  ### Improvements
  - **WebSocket transport abstraction**: Configurable transport layer with `sendPingStrategy` (`'adapter'` | `'native'`) support
  - **Middleware abstraction**: CorsMiddleware now uses `setResponseHeader()` instead of direct Hono context access
  - **Response handling in middlewares**: Proper `false` → 403, Response → cloned and set on context
  - **Path normalization**: Trailing slash stripping for Hono compatibility
  - **Enhanced query handling**: `getAllQueries()` returns `Record<string, string | string[]>`
  - **Validation service**: Zod v4 compatibility with generic type support

  ### Dependency Updates
  - `@asenajs/asena` → `^0.7.0`
  - `hono` → `^4.12.9`
  - `zod` → `^4.3.6` (major version bump)
  - `@hono/zod-validator` → `0.7.6`

  ### Breaking Changes
  - Import paths updated to match Asena core reorganization (`@asenajs/asena/decorators`, `@asenajs/asena/decorators/http`)
  - Zod v4 may require schema adjustments in consumer projects

## 1.4.0

### Minor Changes

- chore(asena) asena version updated

### Patch Changes

- fix(middleware): middleware Response handling and ESLint v9 migration

  **Middleware Fixes:**
  - Replaced HTTPException with Response return in CorsMiddleware and RateLimiterMiddleware
  - Added Response handling support to middlewareParser
  - Aligned with Hono's middleware best practices
  - All middleware tests passing (44/44 tests pass)

  **ESLint v9 Migration:**
  - Migrated from ESLint v8 to v9 flat config system
  - Updated @typescript-eslint packages to 8.46.2
  - Added adapter-specific ignore rules (examples/**, benchmark/**)
  - Replaced @ts-ignore with @ts-expect-error directives
  - Fixed all lint errors (0 errors, 51 warnings)

## 1.3.0

### Minor Changes

- fix(lib): New AsenaWebSocketServer implemented

## 1.2.0

### Minor Changes

- 2d34650: Update compatibility with Asena 0.4.0 and Bun's new type system
  - Updated peer dependency to @asenajs/asena ^0.4.0
  - Fixed Server<WebSocketData> generic type requirements for Bun's latest version
  - Improved type safety for Bun.serve() options with proper ServeOptions typing
  - Added conditional port/unix socket handling for better type compatibility
  - All tests passing with full backward compatibility

## 1.1.0

### Minor Changes

- b647441: new AsenaWebsocketAdapter implementation implemented
