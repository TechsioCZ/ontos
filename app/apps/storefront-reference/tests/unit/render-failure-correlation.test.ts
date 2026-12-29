import { Layer, Effect, FiberSet, Logger, Option, References } from 'effect';
import { expect, it } from 'effect-rstest';
import { Hono } from 'hono';

import { FrameworkScripts } from '../../src/bff/framework-scripts.ts';
import { refuseFailedRender } from '../../src/bff/refuse-failed-render.ts';
import { guardStorefrontRequest } from '../../src/bff/storefront-guard.ts';
import type { GuardMonitors } from '../../src/bff/storefront-guard.ts';
import { host, productWorld } from '../support/product-page-world.ts';

type Monitor = (event: MonitorEvent) => void;
type GuardServices = Effect.Services<ReturnType<typeof guardStorefrontRequest>>;

interface MonitorEvent {
  readonly payload: object;
  readonly type: string;
}

type Monitors = GuardMonitors & { readonly push: (listener: Monitor) => number };
interface Env {
  readonly Variables: { readonly monitors: Monitors };
}

const quiet = () => {};

// review m3: an operator can join the record of a render that did not complete to the reads of the page it was made for
it.effect(
  'writes the record of a failed render under the correlation id the Storefront API was told for the same page',
  () => {
    const world = productWorld({ languages: ['cs'], uses: [] });
    const records: { readonly message: unknown; readonly requestId: unknown }[] = [];
    const logger = Logger.make(({ fiber, message }) => {
      records.push({ message, requestId: fiber.getRef(References.CurrentLogAnnotations)['requestId'] });
    });
    return Effect.gen(function* failedRender() {
      const run = yield* FiberSet.makeRuntimePromise<GuardServices>().pipe(
        Effect.provideContext(yield* Layer.build(Layer.merge(world.layer, FrameworkScripts.layer))),
      );
      const listeners: Monitor[] = [];
      const monitors: Monitors = {
        debug: quiet,
        error: quiet,
        info: quiet,
        push: (listener: Monitor) => listeners.push(listener),
        trace: quiet,
        warn: quiet,
      };
      const app = new Hono<Env>();
      app.use('*', async (context, next) => {
        context.set('monitors', monitors);
        return Option.getOrUndefined(await run(guardStorefrontRequest(context, next)));
      });
      app.use('*', async (context, next) => {
        await run(refuseFailedRender(context, next));
      });
      app.all(
        '*',
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error('internal'));
              },
            }),
            { headers: { 'content-type': 'text/html' } },
          ),
      );
      const response = yield* Effect.promise(
        async () => await app.request(`https://${host}${world.productPath}`, { headers: { host } }),
      );
      expect(response.status).toBe(500);
      const told = new Set(world.reads().map(({ headers }) => headers['x-correlation-id']));
      expect(told.size).toBe(1);
      const [correlation] = [...told];
      expect(correlation).toMatch(/^[0-9a-f]{24}$/u);
      const failed = records.filter(({ message }) => JSON.stringify(message).includes('did not complete'));
      expect(failed).toHaveLength(1);
      expect(failed[0]?.requestId).toBe(correlation);
      // the visitor is told no id: it would tell a request apart from another
      expect(JSON.stringify([...response.headers])).not.toContain(String(correlation));
    }).pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      Effect.provideService(References.MinimumLogLevel, 'Info'),
    );
  },
);
