import { type Context, type Handler, Hono, type MiddlewareHandler, type Next, type ValidationTargets } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Server } from 'bun';
import * as bun from 'bun';
import { join, resolve, sep } from 'node:path';
import { HonoContextWrapper, routeEndpointHandlers, WRAPPER_SYMBOL } from './HonoContextWrapper';
import type { BaseStaticServeParams, WebsocketRouteParams } from '@asenajs/asena/adapter';
import {
  AsenaAdapter,
  type AsenaServeOptions,
  type AsenaStartOptions,
  type BaseMiddleware,
  type BaseValidator,
  assertContextAdapter,
  assertRouteContract,
  ASENA_CONTEXT_CONTRACT,
  HttpException,
  isHttpException,
  prepareContextValidation,
  type RouteParams,
  VALIDATOR_METHODS,
} from '@asenajs/asena/adapter';
import type { GlobalMiddlewareConfig, GlobalMiddlewareRouteConfig } from '@asenajs/asena/server/config';
import { shouldApplyMiddleware } from '@asenajs/asena/utils';
import type {
  HonoAdapterOptions,
  HonoDevtoolsBus,
  HonoDevtoolsStep,
  HonoErrorHandler,
  HonoHandler,
  HonoNotFoundHandler,
  StaticServeExtras,
} from './types';
import { blue, green, red, type ServerLogger, yellow } from '@asenajs/asena/logger';
import { type Hook, zValidator } from '@hono/zod-validator';
import type { ValidationSchema, ValidationSchemaWithHook } from './defaults';
import type { ZodError, ZodType } from 'zod';
import { brandHonoHttpException, ValidationError, warnOnNestedHono } from './errors';
import { middlewareParser } from './utils/middlewareParser';
import { asError, describeThrown, guardThrows, unwrapThrown } from './utils/nonErrorThrow';
import { isServerLogger } from './utils/isServerLogger';
import { compareRoutePriority } from './utils/routePriority';
import type { Context as HonoAdapterContext } from './defaults/Context';
import { HttpMethod } from '@asenajs/asena/web-types';
import { HonoWebsocketAdapter } from './HonoWebsocketAdapter';
import type { WebSocketData } from '@asenajs/asena/web-socket';
import { getMimeType } from 'hono/utils/mime';
import { serveStatic } from './utils/serveStatic';
import { StaticFileReader, statPath } from './utils/staticFileReader';

const JSON_HEADERS = new Headers({ 'Content-Type': 'application/json' });
const NOT_FOUND_BODY = JSON.stringify({ error: 'Not Found' });
const NOT_FOUND_INIT: ResponseInit = { status: 404, headers: JSON_HEADERS };
const INTERNAL_SERVER_ERROR_BODY = JSON.stringify({ error: 'Internal Server Error' });
const INTERNAL_SERVER_ERROR_INIT: ResponseInit = { status: 500, headers: JSON_HEADERS };
const FORBIDDEN_INIT: ResponseInit = { status: 403 };
const RESOLVED_VOID: Promise<void> = Promise.resolve();
const JSON_MEDIA_TYPE_RE = /^application\/([\w.-]+\+)?json$/i;
const QUOTED_STR_RE = /"(?:[^"\\]|\\.)*"/g;
const STATIC_BAD_PATH_RE = /(?:^|[/\\])\.{1,2}(?:$|[/\\])|[/\\]{2,}|\\/;
const STATIC_BAD_REWRITTEN_RE = /(?:^|\/)\.\.(?:$|\/)|\\/;
const STATIC_HEADER_CACHE_MAX = 256;

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as { then?: unknown } | null | undefined)?.then === 'function';

const requestPathname = (url: string): string => {
  const schemeEnd = url.indexOf('://');
  const pathStart = schemeEnd === -1 ? 0 : url.indexOf('/', schemeEnd + 3);

  if (pathStart === -1) return '/';

  let pathEnd = url.indexOf('?', pathStart);

  if (pathEnd === -1) pathEnd = url.indexOf('#', pathStart);

  return pathEnd === -1 ? url.slice(pathStart) : url.slice(pathStart, pathEnd);
};

// RFC 6265 5.1.4
const defaultCookiePath = (requestPath: string): string => {
  const lastSlash = requestPath.lastIndexOf('/');

  return lastSlash <= 0 ? '/' : requestPath.slice(0, lastSlash);
};

// RFC 6265 5.3 step 11: a browser replaces a stored cookie with the same name, domain and path.
// A host-only cookie (no Domain) and one with an explicit Domain are different cookies, so '' stays distinct.
const cookieIdentity = (setCookie: string, requestPath: string): string => {
  const [pair, ...attributes] = setCookie.split(';');
  let domain = '';
  let path = '';

  for (const attribute of attributes) {
    const separator = attribute.indexOf('=');
    const key = attribute
      .slice(0, separator === -1 ? undefined : separator)
      .trim()
      .toLowerCase();
    const value = separator === -1 ? '' : attribute.slice(separator + 1).trim();

    if (key === 'domain') domain = value.replace(/^\./, '').toLowerCase();
    else if (key === 'path') path = value;
  }

  if (!path.startsWith('/')) path = defaultCookiePath(requestPath);

  const separator = pair.indexOf('=');

  return `${(separator === -1 ? '' : pair.slice(0, separator)).trim()}\u0000${domain}\u0000${path}`;
};

// The handle is bound, so its class is gone; core passes the component as the route's `validatorName`,
// read structurally because the published core's RouteParams does not declare it. Ergenecore reads the same field.
const validatorStepName = (route: object, target: string): string => {
  const component = (route as { validatorName?: unknown }).validatorName;

  return typeof component === 'string' && component !== '' ? `${component}.${target}` : target;
};

type CoreRouteParams = RouteParams<HonoAdapterContext, ValidationSchema, StaticServeExtras>;

export interface HonoRouteParams extends Omit<CoreRouteParams, 'staticServe' | 'validator'> {
  staticServe?: CoreRouteParams['staticServe'] | null;
  validator?: CoreRouteParams['validator'] | null;
}

export class HonoAdapter extends AsenaAdapter<HonoAdapterContext, ValidationSchema> {
  public name = 'HonoAdapter';

  public app: Hono;

  private readonly _strict: boolean = false;

  private readonly logErrors: boolean = true;

  private server?: Server<WebSocketData>;

  private options: AsenaServeOptions = {} satisfies AsenaServeOptions;

  /**
   * Whether the *application* registered an error handler. Read only by `start()`, to decide
   * whether the framework's own default needs registering - Hono keeps a single `onError`, so
   * registering both would replace the application's.
   */
  private hasErrorHandler = false;

  /** Whether the application registered an onNotFound hook (see start()) */
  private hasNotFoundHandler = false;

  private devtools?: HonoDevtoolsBus;

  private failedValidations?: WeakMap<ValidationError, HonoDevtoolsStep>;

  private answeredByValidator?: WeakMap<Request, HonoDevtoolsStep>;

  private readonly staticFileReader = new StaticFileReader();

  /**
   * Normalizes a route path for Hono compatibility.
   * Strips trailing slash (except root '/') because Hono's strict:false
   * normalizes incoming request paths by removing trailing slashes.
   * Registered routes must match this normalized form.
   */
  private normalizePath(path: string): string {
    if (path.length > 1 && path.endsWith('/')) {
      return path.slice(0, -1);
    }

    return path;
  }

  /**
   * Stops the HTTP surface and releases everything the adapter owns.
   *
   * The socket goes down first and the WebSocket adapter is torn down after it, for the same
   * reason the core stops the adapter before running `@OnStop`: a transport has to outlive the
   * things that publish through it. Destroying it while a message handler is still running would
   * only turn a shutdown into an error in the log.
   *
   * `finally`, so the two failure directions are both covered - a `server.stop()` that rejects
   * still releases the WebSocket resources, and a WebSocket teardown that fails cannot leave the
   * port bound. A port that survives `stop()` is how a test suite starts failing with
   * EADDRINUSE and how a rolling deploy keeps taking traffic it can no longer serve.
   *
   * @param closeActiveConnections - Whether to drop in-flight connections instead of draining them
   */
  public async stop(closeActiveConnections = true): Promise<void> {
    try {
      if (this.server) {
        await this.server.stop(closeActiveConnections);
      }
    } finally {
      this.staticFileReader.close();
      // Cast because `AsenaWebsocketAdapter` does not declare `shutdown()` - the constructor only
      // ever accepts a HonoWebsocketAdapter, so the narrowing is the one the public API already
      // guarantees.
      const websocketAdapter = this.websocketAdapter as HonoWebsocketAdapter | undefined;

      // Guarded rather than awaited bare: shutdown() already contains its own failures, but a
      // throw from here would replace whatever `server.stop()` was reporting.
      try {
        await websocketAdapter?.shutdown();
      } catch (error) {
        this.logger.error('WebSocket shutdown failed during adapter stop:', error);
      }
    }
  }

  // Deferred route registration
  private routeQueue: HonoRouteParams[] = [];

  /**
   * WebSocket route queue for deferred registration
   * WebSocket routes are queued during initialization and registered when server starts
   */
  private wsRouteQueue: WebsocketRouteParams<HonoAdapterContext>[] = [];

  /**
   * Global middlewares with optional path filtering configuration
   * Middlewares are stored with their pattern config and applied during route registration
   */
  private globalMiddlewares: {
    middleware: BaseMiddleware<HonoAdapterContext>;
    config?: GlobalMiddlewareConfig['routes'];
  }[] = [];

  /**
   * HTML routes for FrontendController pages
   * Stored separately and merged into Bun.serve() routes at start time
   */
  private htmlRoutes = new Map<string, unknown>();

  /**
   * Queue of FrontendController route metadata for deferred logging at start time
   */
  private frontEndRouteQueue: { path: string; controllerName: string; controllerBasePath: string }[] = [];

  private routesRegistered = false;

  private canUsePristineRoutes = false;

  private readonly methodMap = {
    [HttpMethod.GET]: (path: string, ...handlers: any[]) => (this.app as any).get(path, ...handlers),
    [HttpMethod.POST]: (path: string, ...handlers: any[]) => (this.app as any).post(path, ...handlers),
    [HttpMethod.PUT]: (path: string, ...handlers: any[]) => (this.app as any).put(path, ...handlers),
    [HttpMethod.DELETE]: (path: string, ...handlers: any[]) => (this.app as any).delete(path, ...handlers),
    [HttpMethod.PATCH]: (path: string, ...handlers: any[]) => (this.app as any).patch(path, ...handlers),
    [HttpMethod.OPTIONS]: (path: string, ...handlers: any[]) => (this.app as any).options(path, ...handlers),
    [HttpMethod.CONNECT]: (path: string, ...handlers: any[]) =>
      (this.app as any).on([HttpMethod.CONNECT.toUpperCase()], path, ...handlers),
    // HEAD is handled automatically by Hono via GET routes (HTTP spec: HEAD = GET without body).
    // Registering via app.on(['HEAD'], ...) does not work in Hono — it silently 404s.
    [HttpMethod.HEAD]: (path: string, ...handlers: any[]) => (this.app as any).get(path, ...handlers),
    [HttpMethod.TRACE]: (path: string, ...handlers: any[]) =>
      (this.app as any).on([HttpMethod.TRACE.toUpperCase()], path, ...handlers),
    [HttpMethod.ALL]: (path: string, ...handlers: any[]) => (this.app as any).all(path, ...handlers),
  };

  public constructor(options: HonoAdapterOptions);
  public constructor(logger: ServerLogger, websocketAdapter?: HonoWebsocketAdapter, app?: Hono<any, any, any>);
  public constructor(
    loggerOrOptions: ServerLogger | HonoAdapterOptions,
    websocketAdapter?: HonoWebsocketAdapter,
    app?: Hono<any, any, any>,
  ) {
    const options: HonoAdapterOptions = isServerLogger(loggerOrOptions)
      ? { logger: loggerOrOptions, websocketAdapter, app }
      : loggerOrOptions;
    const logger = options.logger;

    super(logger, options.websocketAdapter ?? new HonoWebsocketAdapter(logger));

    if (!this.websocketAdapter.logger && logger) {
      this.websocketAdapter.logger = this.logger;
    }

    this._strict = options.strict ?? false;
    this.logErrors = options.logErrors ?? true;

    if (options.app) {
      this.app = options.app;
    } else {
      this.app = new Hono({ strict: this._strict });
    }

    // Teach isHttpException() about Hono's own exception class. Doing it here rather than at
    // module scope keeps the side effect tied to actually using the adapter.
    brandHonoHttpException();

    // ...and say so if that branding cannot possibly be enough, because `hono` resolved to a copy
    // nested under this package rather than to the application's own.
    warnOnNestedHono(this.logger);
  }

  /**
   * Registers a global middleware with optional path filtering
   *
   * Middlewares are stored and applied during route registration based on include/exclude patterns.
   * This enables zero-runtime-overhead pattern matching.
   *
   * @param middleware - The middleware to register globally
   * @param config - Optional path filtering configuration with include/exclude patterns
   *
   * @example
   * ```typescript
   * // Apply to all routes
   * adapter.use(authMiddleware);
   *
   * // Apply only to specific patterns
   * adapter.use(authMiddleware, {
   *   include: ['/api/*', '/admin/*'],
   *   exclude: ['/api/health']
   * });
   *
   * // Apply to all except specific patterns
   * adapter.use(rateLimitMiddleware, {
   *   exclude: ['/health', '/metrics']
   * });
   * ```
   */
  /**
   * Registers an HTML route for FrontendController pages.
   * HTML routes bypass the middleware chain and are served directly by Bun.serve().
   *
   * @param path - Full URL path (e.g., '/ui/home')
   * @param htmlBundle - The HTML bundle returned by importing an .html file
   */
  public registerHTMLRoute(
    path: string,
    htmlBundle: unknown,
    controllerName: string,
    controllerBasePath: string,
  ): void {
    if (this.htmlRoutes.has(path)) {
      throw new Error(`Duplicate HTML route: "${path}" is already registered.`);
    }

    this.htmlRoutes.set(path, htmlBundle);
    this.frontEndRouteQueue.push({ path, controllerName, controllerBasePath });

    // Register trailing slash variant for consistent routing
    if (path !== '/' && !path.endsWith('/')) {
      this.htmlRoutes.set(`${path}/`, htmlBundle);
    } else if (path !== '/' && path.endsWith('/')) {
      this.htmlRoutes.set(path.slice(0, -1), htmlBundle);
    }
  }

  /**
   * Records every HTTP request for `asena console`: `start()` serves a `fetch` that frames each
   * request in a record, and the adapter adds the steps only it can see - its own 404, its own
   * error response and the legacy `validator:` schemas it checks itself.
   *
   * Core calls this before any route is registered, and only in a process the console spawned.
   * Without the call, `start()` serves `app.fetch` itself and nothing on the request path changes.
   *
   * @param bus - Core's devtools bus as this adapter's server sees it: a record opened through it
   * is reported as that server's
   */
  public attachDevtools(bus: HonoDevtoolsBus): void {
    this.devtools = bus;
    this.failedValidations = new WeakMap();
    this.answeredByValidator = new WeakMap();
  }

  public use(middleware: BaseMiddleware<HonoAdapterContext>, config?: GlobalMiddlewareRouteConfig) {
    // Store middleware with config for deferred application during route registration
    this.globalMiddlewares.push({ middleware, config });
  }

  public async registerRoute(params: HonoRouteParams) {
    // Queue the route for deferred registration
    this.routeQueue.push(params);
  }

  /**
   * Registers a WebSocket route (deferred registration)
   *
   * Routes are queued and will be registered when the server starts.
   * This allows for controller-based logging and optimization.
   *
   * @param params - WebSocket route parameters
   */
  public registerWebsocketRoute(params: WebsocketRouteParams<HonoAdapterContext>): Promise<void> | void {
    // Queue WebSocket route for building during start()
    this.wsRouteQueue.push(params);

    // Also register WebSocket service with adapter for namespace tracking
    if (this.websocketAdapter && params.websocketService) {
      this.websocketAdapter.registerWebSocket(params.websocketService);
    }
  }

  public async start(options?: AsenaStartOptions) {
    // Register all queued routes with optimization
    if (!this.routesRegistered) {
      this.canUsePristineRoutes = this.app.routes.length === 0 && this.globalMiddlewares.length === 0;
      // Register global middlewares at top level BEFORE routes
      // This ensures they run for ALL requests including OPTIONS preflight
      this.registerGlobalMiddlewaresTopLevel();

      await this.optimizeAndRegisterRoutes();
      this.routesRegistered = true;
    }

    // Unconditional 404 default, so an app with no config still answers the same envelope
    // ergenecore does instead of Hono's text/plain. A registered onNotFound has already
    // replaced this - Hono keeps only the last notFound handler, and prepareConfigs runs
    // during APPLICATION_SETUP, before start().
    if (!this.hasNotFoundHandler) {
      this.app.notFound((context) => {
        if (this.getExistingWrapper(context)?._headersStaged) {
          void context.res;
        }

        return this.defaultNotFoundResponse(context.req.path, context.req.method);
      });
    }

    // Same reasoning, for errors. `onError` was registered only when the application declared the
    // hook, so an app with no config answered a 500 and wrote nothing to the ServerLogger: Hono's
    // built-in handler dumps a bare stack to stderr with no path, method or status, `logErrors:
    // false` could not suppress it, and a 4xx produced no output at all.
    if (!this.hasErrorHandler) {
      this.app.onError((error, context) => {
        const response = this.withRequestCookies(this.defaultErrorResponse(unwrapThrown(error), context), context);

        if (this.getExistingWrapper(context)?._headersStaged) {
          void context.res;
        }

        return response;
      });
    }

    this.websocketAdapter.prepareWebSocket(this.options?.wsOptions);

    const serveConfig: any = {
      ...this.options.serveOptions,
      fetch: this.devtools ? this.recordRequests(this.devtools, this.app.fetch) : this.app.fetch,
      websocket: this.websocketAdapter.websocket,
    };

    if (options?.unix) {
      // Bun throws "Cannot specify both hostname and unix", and a port means nothing here
      serveConfig.unix = options.unix;
      delete serveConfig.hostname;
      delete serveConfig.port;
    } else {
      serveConfig.port = this.port;
    }

    // Add HTML routes if any are registered (FrontendController pages)
    // Bun checks routes first, then falls through to fetch (Hono) for API routes
    if (this.htmlRoutes.size > 0) {
      // Bun checks `routes` before falling through to `fetch`, so a page registered on a path an
      // API route also serves silently shadows it: the request answers 200 with the HTML and the
      // API route becomes unreachable while still appearing in the startup log. Ergenecore
      // rejects the same collision at startup; match it rather than ship a route that exists in
      // the logs and not on the wire.
      const reservedPaths = new Set<string>([
        ...this.routeQueue.map((route) => route.path),
        ...this.wsRouteQueue.map((route) => (route.path.startsWith('/') ? route.path : `/${route.path}`)),
      ]);

      for (const htmlPath of this.htmlRoutes.keys()) {
        if (reservedPaths.has(htmlPath)) {
          throw new Error(
            `HTML route collision at "${htmlPath}": path already registered as an API or WebSocket route.`,
          );
        }
      }

      serveConfig.routes = Object.fromEntries(this.htmlRoutes);
    }

    this.server = bun.serve(serveConfig);

    await this.websocketAdapter.startWebsocket(this.server);

    // Log controller-based route information
    if (this.routeQueue.length > 0 || this.wsRouteQueue.length > 0 || this.frontEndRouteQueue.length > 0) {
      this.logger.info('\n' + this.buildControllerBasedLog());
    }

    this.logger.info(
      options?.unix
        ? `Server running at unix:${options.unix}`
        : `Server running at http://localhost:${this.server.port}`,
    );

    return this.server;
  }

  /**
   * Frames each request in a devtools record and enters it for the whole dispatch, so every step
   * lands in it by async context - an `override: true` middleware sees hono's own `Context`, not
   * the Asena wrapper, so the context object cannot be the key. A websocket upgrade is not a
   * request the console inspects, and core can disable the bus while the server keeps serving.
   */
  private recordRequests(bus: HonoDevtoolsBus, fetch: Hono['fetch']): Hono['fetch'] {
    const answeredByAdapter = { kind: 'adapter-default', name: this.name } as const;

    return (request, env, executionCtx) => {
      if (!bus.enabled || request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        return fetch(request, env, executionCtx);
      }

      const record = bus.open(request.method, requestPathname(request.url));

      return bus.run(record, async () => {
        try {
          const response = await fetch(request, env, executionCtx);

          bus.close(record, response.status, this.answeredByValidator?.get(request));

          return response;
        } catch (error) {
          bus.close(record, 500, answeredByAdapter);
          throw error;
        }
      });
    };
  }

  /**
   * Registers the handler for requests that match no route.
   *
   * Separate from {@link onError}: an unmatched route is a routing outcome, not a thrown error,
   * so the application's error handler never sees one and never has to discriminate.
   *
   * @param notFoundHandler - Handler that produces the 404 response
   */
  public onNotFound(notFoundHandler: HonoNotFoundHandler) {
    this.hasNotFoundHandler = true;

    this.app.notFound(async (context) => {
      const wrapper = this.getRequestWrapper(context);

      try {
        const response = await notFoundHandler(wrapper, {
          path: context.req.path,
          method: context.req.method,
        });

        if (response instanceof Response) {
          if (wrapper._headersStaged && response !== wrapper._sentResponse) {
            void context.res;
          }

          return response;
        }
      } catch (error) {
        // onNotFound must not be able to take the server down, and it is deliberately NOT
        // routed to onError - that hook is for errors the application threw itself.
        this.logger.error('onNotFound threw an error, using the default response:', error);
      }

      if (wrapper._headersStaged) {
        void context.res;
      }

      return this.defaultNotFoundResponse(context.req.path, context.req.method);
    });
  }

  /**
   * The 404 both adapters answer when no `onNotFound` is registered, and the log line that goes
   * with it.
   *
   * Hono's own default is `text/plain`, so the same application used to produce a different
   * body depending on which adapter it ran under - the specific complaint that started this
   * work. Registered unconditionally in `start()` so the default holds even for an app with
   * no config at all.
   *
   * `info`, not `warn`: a scanner walking /wp-admin, /.env and /phpmyadmin must not be able to
   * fill the warning stream. Not `debug` either - a 404 nobody can see is how a mistyped route
   * survives to production. Only reached when the framework is the one answering, so an
   * application that shaped its own 404 gets no line from here.
   */
  private defaultNotFoundResponse(path: string, method: string): Response {
    this.recordAdapterDefault();

    if (this.logErrors !== false) {
      this.logger.info('Route not found:', { path, method, status: 404 });
    }

    return new Response(NOT_FOUND_BODY, NOT_FOUND_INIT);
  }

  /**
   * Registers the application's global error handler.
   *
   * Every error the application throws is offered to it first, `HTTPException` included, so an
   * application can reshape its own 401/403/429 envelopes rather than only the 500s. Returning
   * nothing means "not mine, use the default" - the framework then answers, and logs.
   *
   * @param errorHandler - Handler that produces the response for a thrown error
   *
   * @example
   * ```typescript
   * adapter.onError((error, context) => {
   *   if (isHttpException(error)) {
   *     return context.send({ error: error.message }, error.status);
   *   }
   *
   *   return context.send({ error: 'Internal error' }, 500);
   * });
   * ```
   */
  public onError(errorHandler: HonoErrorHandler) {
    this.hasErrorHandler = true;

    this.app.onError(async (carried, context) => {
      // Wrap context for user handler
      const wrapper = this.getRequestWrapper(context);
      const error = unwrapThrown(carried);

      try {
        const customResponse = await errorHandler(error as Error, wrapper);

        // A handler that returns nothing is saying "not mine, use the default" - the contract
        // ergenecore's `respondToError` already implements. Matched on the type rather than on
        // truthiness because an async handler that declines still returns a truthy Promise.
        if (customResponse instanceof Response) {
          const response = this.withRequestCookies(customResponse, context);

          if (wrapper._headersStaged && customResponse !== wrapper._sentResponse) {
            void context.res;
          }

          return response;
        }
      } catch (handlerError) {
        // The `await` above is what brings a rejecting handler here rather than letting it escape
        // as an unhandled rejection.
        this.logger.error('Error handler threw an error, using the default response:', handlerError);
      }

      const response = this.withRequestCookies(this.defaultErrorResponse(error, context), context);

      if (wrapper._headersStaged) {
        void context.res;
      }

      return response;
    });
  }

  /**
   * Carries the request's `Set-Cookie` headers onto an error response, as Bun's CookieMap does for
   * ergenecore. Only cookies: other headers staged with `c.header()` belonged to the unsent response.
   */
  private withRequestCookies(response: Response, context: Context): Response {
    // `newResponse`, not `context.res`: reading `res` materialises it, and Hono then merges every
    // staged header onto the error response.
    const cookies = context.newResponse(null, 200).headers.getSetCookie();

    if (cookies.length === 0) return response;

    // The error response's own cookie wins: an onError that deletes the session must not be undone
    // by the renewal a middleware staged earlier.
    const requestPath = context.req.path;
    const present = new Set(response.headers.getSetCookie().map((cookie) => cookieIdentity(cookie, requestPath)));
    const merged = new Response(response.body, response);

    for (const cookie of cookies) {
      if (!present.has(cookieIdentity(cookie, requestPath))) merged.headers.append('Set-Cookie', cookie);
    }

    return merged;
  }

  /**
   * The response the framework itself answers with, and the log line that goes with it.
   *
   * Reached when the application declared no `onError`, when its handler declined by returning
   * nothing, or when the handler threw. All three mean the framework is producing the response,
   * so it is the framework that has to record what happened - otherwise an `onError` that
   * returns `undefined` swallows a 500 with no trace anywhere.
   *
   * The body is the same one `@asenajs/ergenecore` answers. It used to be `text/plain` for an
   * application with no config and `{error, message, timestamp}` for one whose handler declined,
   * so the same failure produced three different envelopes across the two adapters.
   */
  private defaultErrorResponse(error: unknown, context: Context): Response {
    this.recordDefaultAnswer(error, context.req.raw);
    this.logHandledError(error, context.req.path, context.req.method);

    // Hono's own class first, and deliberately by `instanceof` rather than by the brand. The brand
    // reaches it only because `brandHonoHttpException()` patched the prototype from this class's
    // constructor; if that call is ever removed, reordered, or defeated by `hono/http-exception`
    // resolving to a second copy inside a middleware, every 401 from `hono/basic-auth`,
    // `hono/bearer-auth`, `hono/jwt` and hono's own validator would silently answer 500. This arm
    // costs one check and cannot be defeated that way.
    if (error instanceof HTTPException) {
      return error.getResponse();
    }

    if (isHttpException(error)) {
      // The class from `@asenajs/asena/adapter` - the one applications throw on both adapters -
      // and any foreign copy that still carries a way to build its own response.
      if (typeof error.getResponse === 'function') {
        return error.getResponse();
      }

      // Branded, but with nothing to build a response from. Only `status` is in the contract, so
      // honour that and withhold the body: an exception this adapter does not recognise is not
      // known to carry a message that is safe to send to the caller.
      return new Response(INTERNAL_SERVER_ERROR_BODY, {
        status: error.status,
        headers: JSON_HEADERS,
      });
    }

    return new Response(INTERNAL_SERVER_ERROR_BODY, INTERNAL_SERVER_ERROR_INIT);
  }

  /** A validation failure no handler answered is the validator's answer; the adapter only renders it. */
  private recordDefaultAnswer(error: unknown, request: Request): void {
    const validator = error instanceof ValidationError ? this.failedValidations?.get(error) : undefined;

    if (validator) {
      this.answeredByValidator?.set(request, validator);
    } else {
      this.recordAdapterDefault();
    }
  }

  private recordAdapterDefault(): void {
    if (this.devtools?.enabled) this.devtools.step('adapter-default', this.name);
  }

  /**
   * The status the caller will be answered with, for anything thrown.
   *
   * Shared by `defaultErrorResponse` and `logHandledError` so the response and the log line cannot
   * disagree. They used to: the response was chosen by `instanceof HTTPException` while the log
   * level was chosen by duck-typing a numeric `status` off the error. A plain `Error` carrying a
   * stray `.status = 401` was therefore answered 500 and logged at debug as a 4xx, and a branded
   * exception from a second copy was answered 500 and logged as whatever status it carried.
   */
  private resolveErrorStatus(error: unknown): number {
    if (error instanceof HTTPException) return error.status;

    if (isHttpException(error)) return error.status;

    return 500;
  }

  /**
   * Logs an error that is about to be handed to the application's error handler.
   *
   * The level is derived from the status the client will actually see - via the same
   * `resolveErrorStatus` the response uses, so the two cannot drift. A 4xx is the caller's
   * mistake and the auth/validation layer doing its job, so it must not flood the ERROR stream
   * with stack traces - an unauthenticated request would otherwise be an attacker-controlled log
   * amplifier. Only 5xx carries a stack, because that is the class of failure nobody predicted.
   *
   * `ServerLogger.debug` is optional, so fall back to `info` when an implementation does
   * not provide it.
   */
  private logHandledError(error: unknown, path: string, method: string): void {
    if (this.logErrors === false) return;

    const status = this.resolveErrorStatus(error);
    const isServerError = status >= 500;

    const meta = {
      message: error instanceof Error ? error.message : describeThrown(error),
      path,
      method,
      status,
      ...(isServerError && error instanceof Error ? { stack: error.stack } : {}),
    };

    if (isServerError) {
      this.logger.error('Application error occurred:', meta);

      return;
    }

    // `debug` is optional on ServerLogger, and older @asenajs/asena typings do not declare
    // it at all - read it structurally and fall back to info.
    const debug = (this.logger as { debug?: (message: string, meta?: any) => void }).debug;

    (debug ?? this.logger.info).call(this.logger, 'Request rejected:', meta);
  }

  public async serveOptions(options: () => Promise<AsenaServeOptions> | AsenaServeOptions) {
    this.options = await options();
  }

  public setPort(port: number) {
    this.port = port;
  }

  private prepareMiddlewares(middlewares: BaseMiddleware<HonoAdapterContext>[]): MiddlewareHandler[] {
    return middlewareParser(middlewares, () => this.server);
  }

  private prepareHandler(handler: HonoHandler, pristine = false): Handler {
    if (pristine) {
      return guardThrows((c: Context) => handler(new HonoContextWrapper(c, this.server, true)));
    }

    return guardThrows((c: Context) => {
      const wrapper = this.getRequestWrapper(c);
      const result = handler(wrapper);

      if (wrapper._headersStaged) {
        if (result instanceof Promise) {
          return result.then((res) => {
            if (res instanceof Response && res !== wrapper._sentResponse) {
              void c.res;
            }

            return res;
          });
        }

        if (result instanceof Response && result !== wrapper._sentResponse) {
          void c.res;
        }
      }

      return result;
    });
  }

  private getExistingWrapper(context: Context): HonoContextWrapper | undefined {
    return (context as unknown as Record<symbol, HonoContextWrapper | undefined>)[WRAPPER_SYMBOL];
  }

  private getRequestWrapper(context: Context): HonoContextWrapper {
    return this.getExistingWrapper(context) ?? new HonoContextWrapper(context, this.server);
  }

  private async handleDownstreamError(context: Context, error: unknown): Promise<Response> {
    const err = asError(error);

    context.error = err;
    const response = await (
      this.app as unknown as { errorHandler: (err: Error, c: Context) => Response | Promise<Response> }
    ).errorHandler(err, context);

    context.res = response;

    return context.res;
  }

  private createSingleMiddlewareEndpoint(
    mw: BaseMiddleware<HonoAdapterContext>,
    routeHandler: HonoHandler,
    contextClass: HonoRouteParams['contextClass'],
    hasGlobal: boolean,
  ): Handler {
    return guardThrows((c: Context) => {
      let wrapper: HonoContextWrapper;

      if (contextClass) {
        wrapper = new contextClass(c, this.server) as HonoContextWrapper;
        (c as unknown as Record<symbol, HonoContextWrapper>)[WRAPPER_SYMBOL] = wrapper;
        if (hasGlobal) {
          c.set('_asenaContextWrapper', wrapper);
        }
      } else {
        wrapper = hasGlobal ? this.getRequestWrapper(c) : new HonoContextWrapper(c, this.server);
        (c as unknown as Record<symbol, HonoContextWrapper>)[WRAPPER_SYMBOL] = wrapper;
      }

      let calledNext = false;
      let downstreamPending: Promise<void> | undefined;

      const next = (): Promise<void> => {
        if (calledNext) {
          throw new Error('next() called multiple times');
        }

        calledNext = true;

        try {
          const res: unknown = routeHandler(wrapper);

          if (res instanceof Response) {
            if (wrapper._headersStaged && res !== wrapper._sentResponse) {
              void c.res;
            }

            c.res = res;

            return RESOLVED_VOID;
          }

          if (isThenable(res)) {
            downstreamPending = (res instanceof Promise ? res : Promise.resolve(res)).then(
              (resolved) => {
                if (resolved instanceof Response) {
                  if (wrapper._headersStaged && resolved !== wrapper._sentResponse) {
                    void c.res;
                  }

                  c.res = resolved;
                }
              },
              (err) =>
                this.handleDownstreamError(c, err).then(() => {
                  return;
                }),
            );

            return downstreamPending;
          }

          return RESOLVED_VOID;
        } catch (err) {
          downstreamPending = this.handleDownstreamError(c, err).then(() => {
            return;
          });

          return downstreamPending;
        }
      };

      const finish = (result: unknown): Response | Promise<Response> => {
        if (result === false) {
          if (wrapper._headersStaged) {
            void c.res;
          }

          c.res = new Response('Forbidden', FORBIDDEN_INIT);

          return c.res;
        }

        if (result instanceof Response) {
          if (wrapper._headersStaged && result !== wrapper._sentResponse) {
            void c.res;
          }

          c.res = new Response(result.body, {
            status: result.status,
            headers: result.headers,
          });

          return c.res;
        }

        if (downstreamPending && !c.finalized) {
          return downstreamPending.then(() => {
            if (!c.finalized) {
              throw new Error(
                'Context is not finalized. Did you forget to return a Response object or `await next()`?',
              );
            }

            return c.res;
          });
        }

        if (!c.finalized) {
          throw new Error('Context is not finalized. Did you forget to return a Response object or `await next()`?');
        }

        return c.res;
      };

      const result: unknown = mw.handle(wrapper, next);

      if (isThenable(result)) {
        return (result instanceof Promise ? result : Promise.resolve(result)).then(finish);
      }

      return finish(result);
    });
  }

  private createContractOnlyEndpoint(
    validateContract: (context: HonoContextWrapper) => Promise<void>,
    routeHandler: HonoHandler,
    contextClass: HonoRouteParams['contextClass'],
    hasGlobal: boolean,
  ): Handler {
    return guardThrows((c: Context) => {
      let wrapper: HonoContextWrapper;

      if (contextClass) {
        wrapper = new contextClass(c, this.server) as HonoContextWrapper;
        (c as unknown as Record<symbol, HonoContextWrapper>)[WRAPPER_SYMBOL] = wrapper;
        if (hasGlobal) {
          c.set('_asenaContextWrapper', wrapper);
        }
      } else {
        wrapper = hasGlobal ? this.getRequestWrapper(c) : new HonoContextWrapper(c, this.server);
        (c as unknown as Record<symbol, HonoContextWrapper>)[WRAPPER_SYMBOL] = wrapper;
      }

      return validateContract(wrapper).then(() => {
        const res = routeHandler(wrapper);

        if (wrapper._headersStaged) {
          if (isThenable(res)) {
            return (res instanceof Promise ? res : Promise.resolve(res)).then((resolved) => {
              if (resolved instanceof Response && resolved !== wrapper._sentResponse) {
                void c.res;
              }

              return resolved;
            });
          }

          if (res instanceof Response && res !== wrapper._sentResponse) {
            void c.res;
          }
        }

        return res;
      });
    });
  }

  private createSingleValidatorEndpoint(
    validator: MiddlewareHandler,
    routeHandler: HonoHandler,
    contextClass: HonoRouteParams['contextClass'],
    hasGlobal: boolean,
  ): Handler {
    return guardThrows((c: Context) => {
      let wrapper: HonoContextWrapper | undefined;

      if (contextClass) {
        wrapper = new contextClass(c, this.server) as HonoContextWrapper;
        (c as unknown as Record<symbol, HonoContextWrapper>)[WRAPPER_SYMBOL] = wrapper;
        if (hasGlobal) {
          c.set('_asenaContextWrapper', wrapper);
        }
      }

      const runEndpoint = (): Promise<void> => {
        const currentWrapper =
          wrapper ?? (hasGlobal ? this.getRequestWrapper(c) : new HonoContextWrapper(c, this.server));

        if (!wrapper) {
          (c as unknown as Record<symbol, HonoContextWrapper>)[WRAPPER_SYMBOL] = currentWrapper;
        }

        try {
          const res: unknown = routeHandler(currentWrapper);

          if (res instanceof Response) {
            if (currentWrapper._headersStaged && res !== currentWrapper._sentResponse) {
              void c.res;
            }

            c.res = res;

            return RESOLVED_VOID;
          }

          if (isThenable(res)) {
            return (res instanceof Promise ? res : Promise.resolve(res)).then(
              (resolved) => {
                if (resolved instanceof Response) {
                  if (currentWrapper._headersStaged && resolved !== currentWrapper._sentResponse) {
                    void c.res;
                  }

                  c.res = resolved;
                }
              },
              (err) =>
                this.handleDownstreamError(c, err).then(() => {
                  return;
                }),
            );
          }

          return RESOLVED_VOID;
        } catch (err) {
          return this.handleDownstreamError(c, err).then(() => {
            return;
          });
        }
      };

      const result = validator(c, runEndpoint);

      if (result instanceof Response) {
        return result;
      }

      if (isThenable(result)) {
        return (result instanceof Promise ? result : Promise.resolve(result)).then((resolved) => {
          if (resolved instanceof Response) {
            return resolved;
          }

          return c.finalized ? c.res : undefined;
        });
      }

      return c.finalized ? c.res : undefined;
    });
  }

  /**
   * Prepares static serve options with enhanced features
   * @param staticServe - Base static serve parameters
   * @returns Configured static serve options for Hono
   */
  private prepareStaticServeOptions(staticServe: BaseStaticServeParams) {
    const staticServeOptions: {
      root?: string;
      path?: string;
      precompressed?: boolean;
      mimes?: Record<string, string>;
      rewriteRequestPath?: (path: string) => string;
      onFound?: (path: string, c: Context) => void | Promise<void>;
      onNotFound?: (path: string, c: Context) => void | Promise<void>;
    } = {
      root: staticServe.root,
    };

    if (staticServe.rewriteRequestPath) {
      staticServeOptions.rewriteRequestPath = staticServe.rewriteRequestPath;
    }

    if (staticServe.onFound) {
      if (staticServe.onFound.override) {
        staticServeOptions.onFound = staticServe.onFound.handler;
      } else {
        staticServeOptions.onFound = async (path, c: Context) => {
          // Add cache headers and custom headers
          if (staticServe.extra?.cacheControl) {
            c.header('Cache-Control', staticServe.extra.cacheControl);
          } else {
            // Default cache control for static files
            c.header('Cache-Control', 'public, max-age=31536000');
          }

          // Add custom headers if provided
          if (staticServe.extra?.headers) {
            Object.entries(staticServe.extra.headers).forEach(([key, value]) => {
              c.header(key, value as string);
            });
          }

          // Call user callback
          await staticServe.onFound.handler(path, this.getRequestWrapper(c));
        };
      }
    } else if (staticServe.extra?.cacheControl || staticServe.extra?.headers) {
      // Add default onFound handler if cache or custom headers are specified
      staticServeOptions.onFound = (_path, c: Context) => {
        if (staticServe.extra?.cacheControl) {
          c.header('Cache-Control', staticServe.extra.cacheControl);
        } else {
          c.header('Cache-Control', 'public, max-age=31536000');
        }

        if (staticServe.extra?.headers) {
          Object.entries(staticServe.extra.headers).forEach(([key, value]) => {
            c.header(key, value as string);
          });
        }
      };
    }

    if (staticServe.onNotFound) {
      if (staticServe.onNotFound.override) {
        staticServeOptions.onNotFound = staticServe.onNotFound.handler;
      } else {
        staticServeOptions.onNotFound = (path, c: Context) => {
          staticServe.onNotFound.handler(path, this.getRequestWrapper(c));
        };
      }
    }

    if (staticServe.extra) {
      staticServeOptions.mimes = staticServe.extra.mimes;
      staticServeOptions.precompressed = staticServe.extra.precompressed;
    }

    return staticServeOptions;
  }

  /**
   * Hono's `serveStatic` turns any escape left in the path into a 404, so a path that still
   * carries one is decoded here once: a malformed escape becomes a 400, a decoded path outside
   * the root a 403, and an in-root one is served by its decoded name. Every other request
   * reaches `serveStatic` untouched.
   *
   * The static route owns its request: a miss answers the application's not-found response
   * instead of falling through to a later endpoint, unless an `@Override` onNotFound hook hands it
   * to the route handler.
   */
  private prepareStaticEndpoint(staticServe: BaseStaticServeParams, pristine = false): Handler {
    const options = this.prepareStaticServeOptions(staticServe);
    const serve = serveStatic(options);
    const root = resolve(staticServe.root);
    const rootPrefix = root.endsWith(sep) ? root : root + sep;
    const continuesToHandler = staticServe.onNotFound?.override === true;
    const canFastServe = !staticServe.onFound && !staticServe.extra?.precompressed;
    const extra = staticServe.extra as StaticServeExtras | undefined;
    const hasCustomHeaders = Boolean(extra?.cacheControl || extra?.headers);
    const customCacheControl = extra?.cacheControl ?? 'public, max-age=31536000';
    const extraHeaderEntries = extra?.headers ? Object.entries(extra.headers) : undefined;
    const customMimes = extra?.mimes;
    const rewrite = typeof staticServe.rewriteRequestPath === 'function' ? staticServe.rewriteRequestPath : undefined;
    const rawRoot = staticServe.root ?? './';
    const cachedInits = new Map<string, { mime: string; init: ResponseInit }>();

    const getCachedMeta = (filePath: string): { mime: string; init: ResponseInit } => {
      let meta = cachedInits.get(filePath);

      if (meta === undefined) {
        const mime =
          (customMimes && getMimeType(filePath, customMimes)) || getMimeType(filePath) || 'application/octet-stream';
        const headers = new Headers();

        headers.set('Content-Type', mime);

        if (hasCustomHeaders) {
          headers.set('Cache-Control', customCacheControl);

          if (extraHeaderEntries) {
            for (const [k, v] of extraHeaderEntries) {
              headers.set(k, v);
            }
          }
        }

        meta = { mime, init: { status: 200, headers } };

        if (cachedInits.size >= STATIC_HEADER_CACHE_MAX) {
          const oldestKey = cachedInits.keys().next().value;

          if (oldestKey !== undefined) {
            cachedInits.delete(oldestKey);
          }
        }

        cachedInits.set(filePath, meta);
      }

      return meta;
    };

    const ownMiss = async (run: MiddlewareHandler, context: Context, next: Next) => {
      const response = await run(context, continuesToHandler ? next : () => Promise.resolve());

      if (response || context.finalized) return response;

      return context.notFound();
    };

    const handlePercentPath = async (requestPath: string, context: Context, next: Next) => {
      let decoded: string;

      try {
        decoded = decodeURIComponent(requestPath);
      } catch {
        throw new HttpException(400, { error: 'Bad Request' });
      }

      const rewritten = rewrite ? rewrite(decoded) : decoded;
      const resolved = resolve(join(root, rewritten));

      if (resolved !== root && !resolved.startsWith(rootPrefix)) {
        this.logger.warn(`Path traversal attempt detected: ${decoded} -> ${resolved}`);

        return context.text('Forbidden', 403);
      }

      return ownMiss(serveStatic({ ...options, path: rewritten }), context, next);
    };

    return guardThrows((context: Context, next: Next) => {
      const requestPath = context.req.path;

      if (requestPath.includes('%')) {
        return handlePercentPath(requestPath, context, next);
      }

      if (canFastServe && !context.finalized) {
        const method = context.req.method;

        if (method === 'GET' || method === 'HEAD') {
          if (STATIC_BAD_PATH_RE.test(requestPath)) {
            return ownMiss(serve, context, next);
          }

          const filename = rewrite ? rewrite(requestPath) : requestPath;

          if (rewrite && STATIC_BAD_REWRITTEN_RE.test(filename)) {
            return (async () => {
              await options.onNotFound?.(requestPath, context);
              if (continuesToHandler) {
                return next();
              }

              return context.notFound();
            })();
          }

          let filePath = join(rawRoot, filename);
          let stats = statPath(filePath);

          if (stats?.isDirectory()) {
            filePath = join(filePath, 'index.html');
            stats = statPath(filePath);
          }

          if (stats?.isFile()) {
            if (!context.req.raw.headers.has('range')) {
              const bytes = this.staticFileReader.read(filePath, stats);

              if (bytes !== undefined) {
                const meta = getCachedMeta(filePath);

                if (pristine) {
                  return new Response(bytes, meta.init);
                }

                context.header('Content-Type', meta.mime);

                if (hasCustomHeaders) {
                  context.header('Cache-Control', customCacheControl);

                  if (extraHeaderEntries) {
                    for (const [k, v] of extraHeaderEntries) {
                      context.header(k, v);
                    }
                  }
                }

                return context.body(bytes);
              }
            }

            return ownMiss(serveStatic({ ...options, path: filename }), context, next);
          }

          this.staticFileReader.release(filePath);

          return ownMiss(serveStatic({ ...options, path: filename }), context, next);
        }
      }

      return ownMiss(serve, context, next);
    });
  }

  /**
   * Prepares validation middleware with enhanced error handling
   * @param baseValidator - The validator to prepare
   * @returns Array of Hono middleware handlers for validation
   */
  private async prepareValidator(
    baseValidator: BaseValidator<ValidationSchema | ValidationSchemaWithHook>,
    cache: boolean,
    routeLabel: string,
    route: object,
  ): Promise<MiddlewareHandler[]> {
    if (!baseValidator) {
      return [];
    }

    const validators: MiddlewareHandler[] = [];

    for (const key of VALIDATOR_METHODS) {
      const validatorHandler = baseValidator[key as keyof typeof baseValidator];

      // Skip if not a valid validator
      if (!validatorHandler || typeof validatorHandler.handle !== 'function') {
        continue;
      }

      const stepName = validatorStepName(route, key);

      if (!cache) {
        validators.push(
          this.observeValidator(stepName, async (context, next) => {
            const schema = await validatorHandler.handle();
            if (!schema) {
              this.logger.warn(`Validator for '${key}' returned null/undefined, skipping`);
              return next();
            }
            return this.createValidatorMiddleware(schema, key)(context, next);
          }),
        );
        continue;
      }

      try {
        const schema = await validatorHandler.handle();
        if (!schema) {
          this.logger.warn(`Validator for '${key}' returned null/undefined, skipping`);
          continue;
        }
        validators.push(this.observeValidator(stepName, this.createValidatorMiddleware(schema, key)));
      } catch (error) {
        throw new Error(
          `Validator preparation failed for ${routeLabel} target '${key}': ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }

    return validators;
  }

  /**
   * Core never sees a legacy `validator:` schema run, so the adapter records its step. Hono's compose
   * hands a downstream throw to `onError` where it happened, so only the validator's own reaches `catch`.
   */
  private observeValidator(name: string, validator: MiddlewareHandler): MiddlewareHandler {
    const guarded = guardThrows(validator);
    const bus = this.devtools;
    const failures = this.failedValidations;

    if (!bus || !failures) return guarded;

    const step: HonoDevtoolsStep = { kind: 'validator', name };

    return async (context, next) => {
      if (!bus.enabled) return guarded(context, next);

      bus.step(step.kind, step.name);

      try {
        return await guarded(context, next);
      } catch (error) {
        if (error instanceof ValidationError) failures.set(error, step);

        throw error;
      }
    };
  }

  private createValidatorMiddleware(
    validationSchema: ValidationSchema | ValidationSchemaWithHook,
    key: string,
  ): MiddlewareHandler {
    const schema =
      typeof validationSchema === 'object' && 'schema' in validationSchema
        ? validationSchema.schema
        : (validationSchema as ZodType<any, any, any>);
    const hook: Hook<any, any, any> | undefined =
      typeof validationSchema === 'object' && 'schema' in validationSchema ? validationSchema.hook : undefined;

    if (!schema || typeof schema.parse !== 'function') {
      throw new Error(`Invalid Zod schema provided for '${key}' validator`);
    }

    if (!hook) {
      const target = key as keyof ValidationTargets;

      if (target === 'json') {
        return async (c, next) => {
          const contentType = c.req.raw.headers.get('content-type');
          let value: unknown;

          if (
            contentType === 'application/json' ||
            contentType === 'application/json; charset=utf-8' ||
            contentType === 'application/json;charset=utf-8'
          ) {
            try {
              value = await c.req.json();
            } catch {
              throw new HTTPException(400, { message: 'Malformed JSON in request body' });
            }
          } else {
            if (contentType?.replace(QUOTED_STR_RE, '').includes(',')) {
              throw new HTTPException(400, { message: 'Invalid Content-Type' });
            }

            const mediaType = contentType ? contentType.split(';')[0].trim().toLowerCase() : '';

            if (!JSON_MEDIA_TYPE_RE.test(mediaType)) {
              value = {};
            } else {
              try {
                value = await c.req.json();
              } catch {
                throw new HTTPException(400, { message: 'Malformed JSON in request body' });
              }
            }
          }

          const result = await schema.safeParseAsync(value);

          if (!result.success) {
            this.handleValidationFailure(result.error, key);
          }

          c.req.addValidatedData('json', result.data);
          const nextResult = next();

          if (nextResult !== RESOLVED_VOID) {
            await nextResult;
          }
        };
      }

      if (target === 'query') {
        return async (c, next) => {
          const queries = c.req.queries();
          const value: Record<string, string | string[]> = {};

          for (const k in queries) {
            const v = queries[k];

            if (v !== undefined) {
              value[k] = v.length === 1 ? v[0] : v;
            }
          }

          const result = await schema.safeParseAsync(value);

          if (!result.success) {
            this.handleValidationFailure(result.error, key);
          }

          c.req.addValidatedData('query', result.data);
          const nextResult = next();

          if (nextResult !== RESOLVED_VOID) {
            await nextResult;
          }
        };
      }

      if (target === 'param') {
        return async (c, next) => {
          const result = await schema.safeParseAsync(c.req.param());

          if (!result.success) {
            this.handleValidationFailure(result.error, key);
          }

          c.req.addValidatedData('param', result.data);
          const nextResult = next();

          if (nextResult !== RESOLVED_VOID) {
            await nextResult;
          }
        };
      }

      if (target === 'header') {
        const shape =
          '_def' in schema || '_zod' in schema
            ? 'in' in schema
              ? (schema as unknown as { in?: { shape?: Record<string, unknown> } }).in?.shape
              : (schema as unknown as { shape?: Record<string, unknown> }).shape
            : undefined;
        const caseInsensitiveKeymap = shape
          ? Object.fromEntries(Object.keys(shape).map((k) => [k.toLowerCase(), k]))
          : undefined;

        return async (c, next) => {
          const rawHeaders = c.req.header();
          let value: Record<string, string> = rawHeaders;

          if (caseInsensitiveKeymap) {
            value = {};
            for (const k in rawHeaders) {
              value[caseInsensitiveKeymap[k] || k] = rawHeaders[k];
            }
          }

          const result = await schema.safeParseAsync(value);

          if (!result.success) {
            this.handleValidationFailure(result.error, key);
          }

          c.req.addValidatedData('header', result.data);
          const nextResult = next();

          if (nextResult !== RESOLVED_VOID) {
            await nextResult;
          }
        };
      }

      return zValidator(target, schema, undefined, {
        validationFunction: async (t, value) => {
          const result = await t.safeParseAsync(value);

          return result.success ? result : this.handleValidationFailure(result.error, key);
        },
      });
    }

    return zValidator(key as keyof ValidationTargets, schema, async (result, context) => {
      if (hook) {
        const hookResult = await hook(result, context);
        if (hookResult instanceof Response) return hookResult;
        if (hookResult && typeof hookResult === 'object' && 'response' in hookResult) return hookResult;
      }
      if (result.success) return;
      const { error } = result as unknown as { error: ZodError };
      return this.handleValidationFailure(error, key);
    });
  }

  /**
   * @description Answer a failed validation.
   *
   * Throws a `ValidationError` so the failure travels the same path as every other error and
   * reaches `ConfigService.onError`, which is what the documentation has always described.
   *
   * The adapter used to answer its own 400 here when no error handler was configured, which made
   * a validation failure the one 4xx that reached neither `onError` nor the log. That envelope
   * did not disappear with the branch - it moved onto `ValidationError.getResponse()`, which
   * `defaultErrorResponse` falls back to.
   * @param {ZodError} error - The Zod failure
   * @param {string} target - Which part of the request failed
   * @returns {never} Always throws
   */
  private handleValidationFailure(error: ZodError, target: string): never {
    throw new ValidationError(error, target);
  }

  /**
   * Registers global middlewares at the top level of the Hono app
   *
   * Must be called BEFORE route registration so middlewares run before route matching.
   * This ensures global middlewares (like CORS) handle all requests including
   * OPTIONS preflight requests that don't have explicit route handlers.
   *
   * Uses Hono's native path-based middleware registration:
   * - No config → app.use('*', mw)
   * - Only include patterns → app.use('/api/*', mw) per pattern
   * - Exclude patterns → runtime shouldApplyMiddleware check (Hono has no native exclude)
   */
  private registerGlobalMiddlewaresTopLevel(): void {
    for (const { middleware, config } of this.globalMiddlewares) {
      const parsed = middlewareParser([middleware], () => this.server);

      if (!config) {
        // No pattern filter → apply to all routes
        this.app.use('*', ...parsed);
      } else if (config.include && !config.exclude) {
        // Only include patterns → use Hono's native path matching
        for (const pattern of config.include) {
          this.app.use(pattern, ...parsed);
        }
      } else {
        // Exclude patterns exist → runtime filtering required
        const filtered: MiddlewareHandler = async (c, next) => {
          if (shouldApplyMiddleware(c.req.path, config)) {
            for (const mw of parsed) {
              let called = false;

              await mw(c, async () => {
                called = true;
              });

              if (!called) return;
            }
          }

          await next();
        };

        this.app.use('*', filtered);
      }
    }
  }

  /**
   * Sorts the queued routes and registers each one with its own middlewares.
   *
   * There used to be a "common middleware" optimisation here: routes sharing a base path were
   * mounted on a sub-app and the middlewares they had in common were hoisted to `group.use('*')`.
   * It compared middlewares with `mw.constructor.name`, but by this point a middleware is the
   * plain `{ handle, override }` literal PrepareMiddlewareService builds - so the name was
   * `"Object"` for every one of them and the comparison was always true. Every route in a group
   * got the *first* route's middlewares and had its own filtered away, which silently swapped
   * authorisation guards between sibling routes. Measured at 100 routes it bought nothing, so
   * it is gone rather than repaired.
   */
  private async optimizeAndRegisterRoutes(): Promise<void> {
    // Register HTTP routes
    if (this.routeQueue.length > 0) {
      // Sort routes by priority: static > param > wildcard, more specific first.
      // Hono matches in registration order — correct ordering prevents /:id
      // from catching static routes like /count or /search.
      // @see routePriority.ts for the segment-based comparison algorithm.
      this.routeQueue.sort((a, b) => compareRoutePriority(a.path, b.path));

      for (const route of this.routeQueue) {
        await this.registerRouteDirect(route);
      }
    }

    // Register WebSocket routes
    if (this.wsRouteQueue.length > 0) {
      for (const wsRoute of this.wsRouteQueue) {
        await this.registerWebsocketRouteDirect(wsRoute);
      }
    }

    // Log controller summary
    this.logControllerSummary();
  }

  /**
   * Logs a summary of registered controllers
   */
  private logControllerSummary(): void {
    const httpGroups = this.groupRoutesByController();
    const wsGroups = this.groupWebSocketRoutesByController();

    // Log HTTP controllers
    for (const [controllerName, group] of httpGroups) {
      const routeCount = group.routes.length;
      const routeText = routeCount === 1 ? 'route' : 'routes';

      this.logger.info(
        `${green('✓')} Successfully registered ${yellow('CONTROLLER')} ${blue(controllerName)} ${yellow(`(${routeCount} ${routeText})`)}`,
      );
    }

    // Log WebSocket controllers (only those that don't have HTTP routes)
    for (const [controllerName, group] of wsGroups) {
      if (!httpGroups.has(controllerName)) {
        const routeCount = group.routes.length;
        const routeText = routeCount === 1 ? 'route' : 'routes';

        this.logger.info(
          `${green('✓')} Successfully registered ${yellow('WEBSOCKET')} ${blue(controllerName)} ${yellow(`(${routeCount} ${routeText})`)}`,
        );
      }
    }

    // Log FrontendControllers
    const frontEndGroups = this.groupFrontEndRoutesByController();

    for (const [controllerName, group] of frontEndGroups) {
      const routeCount = group.routes.length;
      const routeText = routeCount === 1 ? 'route' : 'routes';

      this.logger.info(
        `${green('✓')} Successfully registered ${yellow('FRONTEND')} ${blue(controllerName)} ${yellow(`(${routeCount} ${routeText})`)}`,
      );
    }
  }

  /**
   * Registers a WebSocket route directly
   * Converts HTTP GET route to WebSocket upgrade endpoint
   */
  private async registerWebsocketRouteDirect(wsRoute: WebsocketRouteParams<HonoAdapterContext>): Promise<void> {
    const preparedMiddlewares = this.prepareMiddlewares(wsRoute.middlewares || []);

    const normalizedWsPath = this.normalizePath(`/${wsRoute.path}`);

    const upgrade = async (c: Context, next: Next) => {
      const websocketData = c.get('_websocketData') || {};

      const id = bun.randomUUIDv7();

      const dataPath = normalizedWsPath.startsWith('/') ? normalizedWsPath.slice(1) : normalizedWsPath;
      const data: WebSocketData = { values: websocketData, id, path: dataPath };
      const upgradeResult = this.server?.upgrade(c.req.raw, { data });

      if (upgradeResult) {
        return new Response(null);
      }

      await next(); // Failed
    };

    routeEndpointHandlers.add(upgrade);
    (this.app as any).get(normalizedWsPath, ...preparedMiddlewares, upgrade);
  }

  /**
   * Registers a single route directly without grouping.
   *
   * Route middlewares run before the route's validator - global middlewares → route
   * middlewares → validator → handler - matching ergenecore.
   */
  private async registerRouteDirect(route: HonoRouteParams): Promise<void> {
    const routeLabel = `${route.method.toUpperCase()} ${route.path}`;
    const contextClass = route.contextClass;
    assertRouteContract(route, contextClass, routeLabel);
    assertContextAdapter(contextClass, 'hono-adapter');

    const validators = route.validator
      ? await this.prepareValidator(route.validator, route.validatorCache !== false, routeLabel, route)
      : [];
    const contract = route.contextContract ?? contextClass?.[ASENA_CONTEXT_CONTRACT];
    const validateContract = contract ? prepareContextValidation(contract) : undefined;

    const methodHandler =
      this.methodMap[route.method] ??
      ((path: string, ...handlers: any[]) => (this.app as any).on([route.method.toUpperCase()], path, ...handlers));

    const normalizedPath = this.normalizePath(route.path);
    const routeMiddlewares = route.middlewares || [];
    const hasGlobal = !this.canUsePristineRoutes;

    if (!route.staticServe) {
      if (
        routeMiddlewares.length === 1 &&
        !routeMiddlewares[0].override &&
        validators.length === 0 &&
        !validateContract
      ) {
        const composed = this.createSingleMiddlewareEndpoint(
          routeMiddlewares[0],
          route.handler,
          contextClass,
          hasGlobal,
        );

        routeEndpointHandlers.add(composed);
        methodHandler(normalizedPath, composed);

        return;
      }

      if (routeMiddlewares.length === 0 && validators.length === 0 && validateContract) {
        const composed = this.createContractOnlyEndpoint(validateContract, route.handler, contextClass, hasGlobal);

        routeEndpointHandlers.add(composed);
        methodHandler(normalizedPath, composed);

        return;
      }

      if (routeMiddlewares.length === 0 && validators.length === 1 && !validateContract) {
        const composed = this.createSingleValidatorEndpoint(validators[0], route.handler, contextClass, hasGlobal);

        routeEndpointHandlers.add(composed);
        methodHandler(normalizedPath, composed);

        return;
      }
    }

    const routeWrapper: MiddlewareHandler[] = contextClass
      ? [
          async (context, next) => {
            const wrapper = new contextClass(context, this.server) as HonoContextWrapper;
            (context as unknown as Record<symbol, HonoContextWrapper>)[WRAPPER_SYMBOL] = wrapper;
            context.set('_asenaContextWrapper', wrapper);
            await next();
          },
        ]
      : [];
    const preparedMiddlewares = this.prepareMiddlewares(routeMiddlewares);
    const contractValidator: MiddlewareHandler[] = validateContract
      ? [
          guardThrows(async (context, next) => {
            await validateContract(this.getRequestWrapper(context));
            await next();
          }),
        ]
      : [];

    const allMiddlewares = [...routeWrapper, ...preparedMiddlewares, ...validators, ...contractValidator];

    const isPristine = this.canUsePristineRoutes && allMiddlewares.length === 0;
    const endpoint = route.staticServe
      ? this.prepareStaticEndpoint(route.staticServe, isPristine)
      : this.prepareHandler(route.handler, isPristine);

    routeEndpointHandlers.add(endpoint);

    if (!route.staticServe) {
      methodHandler(normalizedPath, ...allMiddlewares, endpoint);

      return;
    }

    const staticHandlers: Handler[] = [endpoint];

    if (route.staticServe.onNotFound?.override) {
      const handler = this.prepareHandler(route.handler);

      routeEndpointHandlers.add(handler);
      staticHandlers.push(handler);
    }

    methodHandler(normalizedPath, ...allMiddlewares, ...staticHandlers);
  }

  /**
   * Groups HTTP routes by controller name
   *
   * Creates a map of controller names to their routes for organized logging.
   * Each group contains the controller's base path and all its routes.
   *
   * @returns Map of controller names to route groups
   *
   * @example
   * ```typescript
   * groupRoutesByController()
   * // => Map {
   * //   'UserController' => {
   * //     basePath: '/users',
   * //     routes: [{ method: 'GET', path: '/users' }, { method: 'POST', path: '/users' }]
   * //   }
   * // }
   * ```
   */
  private groupRoutesByController(): Map<string, { basePath: string; routes: { method: string; path: string }[] }> {
    const groups = new Map<string, { basePath: string; routes: { method: string; path: string }[] }>();

    for (const route of this.routeQueue) {
      const controllerName = route.controllerName || 'Unknown';
      const controllerBasePath = route.controllerBasePath || '/';
      let group = groups.get(controllerName);

      if (!group) {
        group = {
          basePath: controllerBasePath,
          routes: [],
        };
        groups.set(controllerName, group);
      }

      group.routes.push({
        method: route.method.toUpperCase(),
        path: route.path,
      });
    }

    return groups;
  }

  /**
   * Groups WebSocket routes by controller name
   *
   * Creates a map of controller names to their WebSocket routes for organized logging.
   *
   * @returns Map of controller names to WebSocket route groups
   *
   * @example
   * ```typescript
   * groupWebSocketRoutesByController()
   * // => Map {
   * //   'ChatController' => {
   * //     basePath: '/chat',
   * //     routes: [{ path: '/chat' }]
   * //   }
   * // }
   * ```
   */
  private groupWebSocketRoutesByController(): Map<string, { basePath: string; routes: { path: string }[] }> {
    const groups = new Map<string, { basePath: string; routes: { path: string }[] }>();

    for (const wsRoute of this.wsRouteQueue) {
      const controllerName = wsRoute.controllerName || 'Unknown';
      const controllerBasePath = wsRoute.path; // WebSocket uses path as base path
      let group = groups.get(controllerName);

      if (!group) {
        group = {
          basePath: controllerBasePath,
          routes: [],
        };
        groups.set(controllerName, group);
      }

      group.routes.push({
        path: wsRoute.path,
      });
    }

    return groups;
  }

  /**
   * Builds controller-based log output
   *
   * Creates a formatted string showing all routes grouped by controller,
   * with HTTP and WebSocket routes clearly organized.
   *
   * @returns Formatted log string
   *
   * @example
   * Output format:
   * ```
   * Registered routes:
   *
   *   UserController (/users):
   *     GET /users
   *     GET /users/:id
   *     POST /users
   *
   *   ChatController (/chat):
   *     WS /chat
   * ```
   */
  private buildControllerBasedLog(): string {
    const httpGroups = this.groupRoutesByController();
    const wsGroups = this.groupWebSocketRoutesByController();

    // Merge WebSocket groups into HTTP groups
    for (const [controllerName, wsGroup] of wsGroups) {
      const httpGroup = httpGroups.get(controllerName);

      if (httpGroup) {
        // Add WebSocket routes to existing controller group
        for (const wsRoute of wsGroup.routes) {
          httpGroup.routes.push({
            method: 'WS',
            path: wsRoute.path,
          });
        }
      } else {
        // Create new group for WebSocket-only controller
        httpGroups.set(controllerName, {
          basePath: wsGroup.basePath,
          routes: wsGroup.routes.map((r) => ({
            method: 'WS',
            path: r.path,
          })),
        });
      }
    }

    // Build log output with colors
    const lines: string[] = [];

    // Sort controllers alphabetically for consistent output
    const sortedControllers = Array.from(httpGroups.entries()).sort(([a], [b]) => a.localeCompare(b));

    for (const [controllerName, group] of sortedControllers) {
      lines.push(`  ${blue(controllerName)} ${yellow(`(${group.basePath})`)}`);

      // Sort routes: GET first, then POST, PUT, PATCH, DELETE, WS
      const methodOrder = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'WS'];
      const sortedRoutes = group.routes.sort((a, b) => {
        const orderA = methodOrder.indexOf(a.method);
        const orderB = methodOrder.indexOf(b.method);

        return orderA - orderB;
      });

      for (const route of sortedRoutes) {
        // Colorize method based on type
        let coloredMethod = route.method;

        if (route.method === 'GET') {
          coloredMethod = green(route.method);
        } else if (route.method === 'POST') {
          coloredMethod = blue(route.method);
        } else if (route.method === 'PUT') {
          coloredMethod = yellow(route.method);
        } else if (route.method === 'DELETE') {
          coloredMethod = red(route.method);
        } else if (route.method === 'WS') {
          coloredMethod = blue(route.method);
        }

        lines.push(`    ${coloredMethod} ${route.path}`);
      }

      lines.push(''); // Empty line between controllers
    }

    // Add FrontendController groups
    const frontEndGroups = this.groupFrontEndRoutesByController();
    const sortedFrontEnd = Array.from(frontEndGroups.entries()).sort(([a], [b]) => a.localeCompare(b));

    for (const [controllerName, group] of sortedFrontEnd) {
      lines.push(`  ${blue(controllerName)} ${yellow(`(${group.basePath})`)}`);

      for (const route of group.routes) {
        lines.push(`    ${green('HTML')} ${route.path}`);
      }

      lines.push('');
    }

    return lines.join('\n');
  }

  /**
   * Groups FrontendController routes by controller name for logging
   */
  private groupFrontEndRoutesByController(): Map<string, { basePath: string; routes: { path: string }[] }> {
    const groups = new Map<string, { basePath: string; routes: { path: string }[] }>();

    for (const route of this.frontEndRouteQueue) {
      let group = groups.get(route.controllerName);

      if (!group) {
        group = {
          basePath: route.controllerBasePath,
          routes: [],
        };
        groups.set(route.controllerName, group);
      }

      group.routes.push({ path: route.path });
    }

    return groups;
  }
}
