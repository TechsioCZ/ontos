import { Effect, flow, Schema } from 'effect';
import type { ActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import { withRelayParent } from '../relay-parent.ts';
import { dispatchModuleApiRequest } from '../../src/module-api/transport.ts';

class CurrencyRequestDenied extends Schema.TaggedError<CurrencyRequestDenied>()('CurrencyRequestDenied', {}) {}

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
const forward = Effect.fn('Currency.forward')(function* forward(input: RequestInfo | URL, init?: RequestInit) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const [, mount, owner, build, prefix, ...operation] = url.pathname.split('/');
  if (
    url.origin !== currencyOrigin ||
    request.method !== 'POST' ||
    url.search !== '' ||
    mount !== 'module-api' ||
    owner === undefined ||
    owner === '' ||
    build === undefined ||
    build === '' ||
    prefix !== `${owner}-api` ||
    !paths.has(`${owner}/${operation.join('/')}`)
  ) {
    return yield* new CurrencyRequestDenied();
  }
  return yield* dispatchModuleApiRequest(request);
});
export const currencyFetch = Effect.map(Effect.context<ActiveApplicationCompositionService>(), (services) =>
  flow(withRelayParent(forward), Effect.runPromiseWith(services)),
);
