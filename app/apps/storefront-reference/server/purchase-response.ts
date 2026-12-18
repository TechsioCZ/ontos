import type appServerPlugin from '@modern-js/app-tools/server-plugin';
import { Effect, Option } from 'effect';
import { flow } from 'effect/Function';

import { answerPurchase } from '../src/bff/purchase-response.ts';
import { serverRuntime } from '../src/runtime/server-effect-runtime.ts';

/** A purchase answer is the response; for anything else the framework goes on. */
const handler = flow(answerPurchase, Effect.map(Option.getOrUndefined), serverRuntime.runPromise);

/** Answers a Variant's price and availability, asked of a page's own address, from the view the gate released. */
export const purchaseResponsePlugin: ReturnType<typeof appServerPlugin> = {
  name: 'storefront:purchase-response',
  setup(api) {
    api.onPrepare(() => {
      api.getServerContext().middlewares.push({
        handler,
        method: 'get',
        name: 'storefront:purchase-response',
        order: 'pre',
        path: '*',
      });
    });
  },
};
