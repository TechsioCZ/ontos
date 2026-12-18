import type appServerPlugin from '@modern-js/app-tools/server-plugin';
import { flow } from 'effect/Function';

import { refuseFailedRender } from '../src/bff/refuse-failed-render.ts';
import { serverRuntime } from '../src/runtime/server-effect-runtime.ts';
import { purchaseResponsePlugin } from './purchase-response.ts';
import { storefrontGuardPlugin } from './storefront-server.ts';

const refuseFailedRenders: ReturnType<typeof appServerPlugin> = {
  name: 'storefront:refuse-failed-renders',
  setup(api) {
    api.onPrepare(() => {
      api.getServerContext().middlewares.push({
        handler: flow(refuseFailedRender, serverRuntime.runPromise),
        method: 'all',
        name: 'storefront:refuse-failed-renders',
        order: 'pre',
        path: '*',
      });
    });
  },
};

/** The guard is the outermost of the two. The address resolution it stands on is set in `src/runtime/storefront-server-runtime.ts`. */
export default { plugins: [storefrontGuardPlugin, purchaseResponsePlugin, refuseFailedRenders] };
