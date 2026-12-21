import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpMethod } from '@asenajs/asena/web-types';
import { z } from 'zod';
import type { HonoContextWrapper } from '../lib/HonoContextWrapper';
import { Context, HonoAdapter } from '../index';

type Next = () => Promise<void>;

const logger = { info: () => {}, warn: () => {}, error: () => {}, profile: () => {} } as any;

class QueryContext extends Context.define({ query: z.object({}) }) {}

const stage = {
  handle: async (context: HonoContextWrapper, next: Next) => {
    context.setResponseHeader('X-Staged', '1');
    await next();
  },
} as any;

const stageThenThrow = {
  handle: async (context: HonoContextWrapper, next: Next) => {
    context.setResponseHeader('X-Staged', '1');
    await next();
    throw new Error('after next');
  },
} as any;

const pass = {
  handle: async (_context: HonoContextWrapper, next: Next) => {
    await next();
  },
} as any;

const queryValidator = { query: { handle: () => z.object({}) } } as any;

const rejectingHook = {
  query: {
    handle: () => ({
      schema: z.object({ need: z.string() }),
      hook: () => new Response('hook', { status: 422 }),
    }),
  },
} as any;

describe('routes composed into one Hono handler behave like the composed chain', () => {
  let adapter: HonoAdapter | undefined;
  let directory: string | undefined;

  afterEach(async () => {
    await adapter?.stop();
    adapter = undefined;

    if (directory) fs.rmSync(directory, { recursive: true, force: true });

    directory = undefined;
  });

  const request = async (route: Record<string, unknown>, globals: any[] = [], url = '/route') => {
    adapter = new HonoAdapter(logger);
    adapter.setPort(0);

    for (const middleware of globals) adapter.use(middleware);

    adapter.registerRoute({ method: HttpMethod.GET, path: '/route', middlewares: [], ...route } as any);

    const server = await adapter.start();

    return fetch(`http://localhost:${server.port}${url}`);
  };

  const shapes: [string, Record<string, unknown>, any[]][] = [
    ['route middleware', { middlewares: [stage] }, []],
    ['global middleware', {}, [stage]],
    ['global middleware and a route middleware', { middlewares: [pass] }, [stage]],
    ['global middleware and a contract', { contextClass: QueryContext }, [stage]],
    ['global middleware and a validator', { validator: queryValidator }, [stage]],
    ['route middleware and a contract', { middlewares: [stage], contextClass: QueryContext }, []],
    ['route middleware and a validator', { middlewares: [stage], validator: queryValidator }, []],
  ];

  for (const [name, route, globals] of shapes) {
    describe(name, () => {
      it('keeps a staged header on send()', async () => {
        const response = await request(
          { ...route, handler: (context: HonoContextWrapper) => context.send({ ok: true }) },
          globals,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get('x-staged')).toBe('1');
      });

      it('keeps a staged header on a raw Response', async () => {
        const response = await request({ ...route, handler: async () => new Response('raw') }, globals);

        expect(await response.text()).toBe('raw');
        expect(response.headers.get('x-staged')).toBe('1');
      });

      it('keeps a staged header when the handler throws', async () => {
        const handler = () => {
          throw new Error('boom');
        };
        const response = await request({ ...route, handler }, globals);

        expect(response.status).toBe(500);
        expect(response.headers.get('x-staged')).toBe('1');
      });

      it('keeps a header and a cookie set after send()', async () => {
        const handler = async (context: HonoContextWrapper) => {
          const response = context.send('body');

          context.setResponseHeader('X-Late', 'late');
          await context.setCookie('late', '1');

          return response;
        };
        const response = await request({ ...route, handler }, globals);

        expect(response.headers.get('x-late')).toBe('late');
        expect(response.headers.get('x-staged')).toBe('1');
        expect(response.headers.getSetCookie()).toEqual(['late=1; Path=/']);
      });
    });
  }

  it('keeps staged headers when a middleware throws after next()', async () => {
    const response = await request({
      middlewares: [stageThenThrow],
      handler: () => new Response('raw', { headers: { Vary: 'Accept' } }),
    });

    expect(response.status).toBe(500);
    expect(response.headers.get('x-staged')).toBe('1');
    expect(response.headers.get('vary')).toBe('Accept');
  });

  it('keeps a header the handler staged before throwing on a contract route', async () => {
    const handler = (context: HonoContextWrapper) => {
      context.setResponseHeader('X-Handler', '1');
      throw new Error('boom');
    };
    const response = await request({ contextClass: QueryContext, handler });

    expect(response.status).toBe(500);
    expect(response.headers.get('x-handler')).toBe('1');
  });

  it('keeps staged headers on the response of a validator hook', async () => {
    const response = await request({ middlewares: [stage], validator: rejectingHook, handler: () => new Response() });

    expect(response.status).toBe(422);
    expect(response.headers.get('x-staged')).toBe('1');
  });

  it('answers a plain object like a chain of Hono handlers does', async () => {
    const response = await request({ middlewares: [pass], handler: () => ({ plain: true }) });

    expect(response.status).toBe(204);
  });

  it('answers 204 when the handler of a validated route returns nothing', async () => {
    const response = await request({ validator: queryValidator, handler: () => undefined });

    expect(response.status).toBe(204);
  });

  it('answers 500 when the handler of a contract route returns nothing', async () => {
    const response = await request({ contextClass: QueryContext, handler: () => undefined });

    expect(response.status).toBe(500);
  });

  it('rejects a second next() instead of throwing from it', async () => {
    let second: unknown;
    const twice = {
      handle: async (_context: HonoContextWrapper, next: Next) => {
        await next();
        second = next();
        await (second as Promise<void>).catch(() => {});
      },
    } as any;
    const response = await request({
      middlewares: [twice],
      handler: (context: HonoContextWrapper) => context.send('once'),
    });

    expect(second).toBeInstanceOf(Promise);
    expect(await response.text()).toBe('once');
  });

  it('names a downloaded static file and leaves an inline one alone', async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'asena-static-'));
    fs.writeFileSync(path.join(directory, 'report.pdf'), 'pdf');
    fs.writeFileSync(path.join(directory, 'note.txt'), 'note');

    const staticServe = { root: directory, rewriteRequestPath: (value: string) => value.replace(/^\/files/, '') };
    const pdf = await request({ path: '/files/*', staticServe, handler: () => {} }, [], '/files/report.pdf');
    const text = await fetch(new URL('/files/note.txt', pdf.url));

    expect(pdf.headers.get('content-disposition')).toBe('inline; filename="report.pdf"');
    expect(await text.text()).toBe('note');
    expect(text.headers.get('content-disposition')).toBeNull();
  });
});
