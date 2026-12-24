import { describe, expect, it } from 'bun:test';
import { HttpMethod } from '@asenajs/asena/web-types';
import { HonoAdapter } from '../lib/HonoAdapter';
import { createMockLogger } from './utils/testHelpers';

describe('route log', () => {
  it('lists controllers in code unit order', async () => {
    const adapter = new HonoAdapter({ logger: createMockLogger() });

    for (const controllerName of ['aHttp', 'BHttp']) {
      await adapter.registerRoute({
        method: HttpMethod.GET,
        path: `/${controllerName}`,
        middlewares: [],
        handler: () => new Response(),
        staticServe: undefined,
        controllerName,
        controllerBasePath: `/${controllerName}`,
      } as any);
    }

    for (const name of ['aPage', 'BPage']) adapter.registerHTMLRoute(`/${name}`, {}, name, `/${name}`);

    const log = Bun.stripANSI(adapter['buildControllerBasedLog']());
    const names = Array.from(log.matchAll(/^ {2}(\S+) \(/gm), (match) => match[1]);

    expect(names).toEqual(['BHttp', 'aHttp', 'BPage', 'aPage']);
  });
});
