import { serveStorefrontRequest } from '../src/entry.storefront-backend.ts';
import type appServerPlugin from '@modern-js/app-tools/server-plugin';
import { Config, Effect, Option, Predicate, Schema } from 'effect';
import { flow } from 'effect/Function';

import { NodeServerSchema, refuseBeforeFramework } from '../src/bff/early-refusal-listener.ts';
import { exposeNonceToFramework } from '../src/bff/framework-nonce.ts';
import { FrameworkScripts } from '../src/bff/framework-scripts.ts';
import { StorefrontSecurity } from '../src/bff/storefront-security.ts';
import { storefrontServerRuntime } from '../src/runtime/storefront-server-runtime.ts';

type ServerApi = Parameters<NonNullable<ReturnType<typeof appServerPlugin>['setup']>>[0];

/** The guard as the framework's middleware: the one request in, the response of the guard out, or none to let the framework go on. */
const guardHandler = flow(
  serveStorefrontRequest,
  Effect.map(Option.getOrUndefined),
  storefrontServerRuntime.runPromise,
);

/**
 * The storefront's guard as a plugin of the framework's server. The backend is built once when the server starts: a
 * deployment statement that is not valid, or one whose homepage cannot be read within a page's call budget, fails the
 * start, and so does a production build whose own inline scripts cannot be named. The framework is made to write the nonce of each
 * response itself on the inline scripts it renders, and the policy names the build's static ones by hash. The guard is a
 * pre-middleware, so it runs before every framework middleware that serves or renders, and it is registered ahead of the
 * render-failure guard, so it is the outermost of the two. A request the framework's Node adapter cannot even read (TRACE,
 * a host with credentials or a comma list) never reaches a middleware, so those are answered on the Node server itself.
 */
const registerGuard = Effect.fn('StorefrontServer.registerGuard')(function* register(api: ServerApi) {
  // Only a production server has a built `dist/html` to name the inline scripts from: `modern dev` cleans `dist` and
  // serves templates the bundler builds in memory, so a development server starts without hash sources (its pages are not
  // asserted to hydrate under the production policy), while a production start still fails without them.
  const development = yield* Config.String('NODE_ENV').pipe(Config.withDefault('production'));
  if (development !== 'development') {
    yield* FrameworkScripts.remember(api.getServerContext().distDirectory);
  }
  const security = yield* StorefrontSecurity;
  yield* Effect.sync(() => {
    const context = api.getServerContext();
    const nodeServer = Predicate.hasProperty(context, 'nodeServer') ? context.nodeServer : undefined;
    if (Schema.is(NodeServerSchema)(nodeServer)) {
      refuseBeforeFramework(nodeServer, security);
    }
    exposeNonceToFramework(api.getServerConfig());
    api.getServerContext().middlewares.push({
      handler: guardHandler,
      method: 'all',
      name: 'storefront:request-guard',
      order: 'pre',
      path: '*',
    });
  });
});

export const storefrontGuardPlugin: ReturnType<typeof appServerPlugin> = {
  name: 'storefront:request-guard',
  setup(api) {
    api.onPrepare(flow(() => registerGuard(api), storefrontServerRuntime.runPromise));
  },
};
