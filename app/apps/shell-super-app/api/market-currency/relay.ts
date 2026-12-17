import { Effect, flow } from 'effect';
import type { ActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import { dispatchModuleApiRequest } from '../../src/module-api/transport.ts';

// Like the Symmy ingress, stay on the approved native release transport, never public loopback.
export const currencyOrigin = 'https://market-currency.invalid';
const paths = new Set([
  'commerce-market-catalog/reads/current-market-catalog',
  'merchandise/reads/records',
  'merchandise/merchandise/actions/manage-markets',
  'pricing/reads/current-supported-currencies',
  'pricing/pricing/actions/set-supported-currencies',
  'commerce-customer-context/reads/purchase-currency-policy-current',
  'commerce-customer-context/commerce-customer-context/actions/administer-purchase-currency-policy',
]);
const forward = (input: RequestInfo | URL, init?: RequestInit) =>
  Effect.gen(function* () {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const [, mount, owner, build, prefix, ...operation] = url.pathname.split('/');
    if (
      url.origin !== currencyOrigin ||
      request.method !== 'POST' ||
      url.search ||
      mount !== 'module-api' ||
      !owner ||
      !build ||
      prefix !== `${owner}-api` ||
      !paths.has(`${owner}/${operation.join('/')}`)
    )
      return yield* Effect.fail(new Error('Invalid currency owner request'));
    return yield* dispatchModuleApiRequest(request);
  });
export const currencyFetch = Effect.map(Effect.context<ActiveApplicationCompositionService>(), (services) =>
  flow(forward, Effect.runPromiseWith(services)),
);
