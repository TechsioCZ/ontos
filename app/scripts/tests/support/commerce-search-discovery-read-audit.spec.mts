import { inspect } from 'node:util';
import { Effect } from 'effect';
import { discoveryGuestCorrelations } from '../../integration/support/commerce-search-discovery-guest.mts';
import { verifyDiscoveryReadAudit } from '../../integration/support/commerce-search-discovery-read-audit.mts';

type Binding = Omit<Parameters<typeof verifyDiscoveryReadAudit>[0], 'transcript' | 'verifyNoHistory'>;
export const runReadAudit = (
  input: Binding,
  change: (records: readonly string[]) => string = (records) => records.join(''),
  verifyNoHistory: Effect.Effect<void, Error> = Effect.void,
) => {
  const { clientId, storefrontAppId, tenantId } = input.tenants.first;
  const records =
    discoveryGuestCorrelations(input.guestProof)?.map((correlationId, index) => {
      const annotations = {
        actorKind: 'guest',
        channel: 'B2C',
        clientPrincipalId: clientId,
        compositionRevision: input.composition.revision,
        correlationId,
        latencyMillis: index * 12,
        outcomeClass: 'success',
        outcomeCode: 'SUCCESS',
        ownersCalled: index === 0 ? ['storefront-registry', 'commerce-search'] : ['commerce-search'],
        routeKey: 'search.list',
        searchDelegationMillis: index * 2,
        searchOwnerMillis: index * 7,
        searchPreRegistryMillis: index,
        searchRegistryMillis: index,
        status: 200,
        storefrontAppId,
        tenantId,
      };
      const completion = {
        'http.request.method': 'POST',
        'http.response.status_class': '2xx',
        'http.response.status_code': 200,
        'http.route': '/storefront/v1/product-searches',
        'ontos.cause.defects': 0,
        'ontos.cause.failures': 0,
        'ontos.cause.interruptions': 0,
        'ontos.db.calls': 2,
        'ontos.db.total_ms': 1.25,
        'ontos.duration_ms': 12.345678,
        'ontos.operation.count': 0,
        'ontos.outcome': 'success',
        'ontos.schema.version': 1,
      };
      const prefix = `[12:30:59.124] INFO (#${index + 1}): `;
      return `${prefix}Commerce storefront request ${inspect(annotations)}\n${prefix}ontos.request.completed ${inspect(completion)}\n`;
    }) ?? [];
  return verifyDiscoveryReadAudit({ ...input, transcript: Effect.sync(() => change(records)), verifyNoHistory });
};
