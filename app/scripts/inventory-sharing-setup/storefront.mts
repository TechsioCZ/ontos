import { DateTime, Effect } from 'effect';
import type { CurrentMarketCatalogResponse } from '../../verticals/commerce-market-catalog/shared/apis/current-market-catalog.ts';
import { executeCurrentMarketCatalogWithAuthorization } from '../../verticals/commerce-market-catalog/src/api/current-market-catalog-client.ts';
import type {
  ListedStorefrontApplication,
  ListStorefrontApplicationsRequest,
  ListStorefrontApplicationsResponseSchema,
} from '../../verticals/storefront-registry/shared/apis/list-storefront-applications.ts';
import { executeListStorefrontApplicationsWithAuthorization } from '../../verticals/storefront-registry/src/api/list-storefront-applications-client.ts';
import { operatorSession, SetupFailure } from './operator.mts';
import type { OperatorSession, OperatorTarget } from './operator.mts';

export interface StorefrontTarget extends OperatorTarget {
  readonly marketId: string;
  readonly storefrontAppId: string;
}
const invalid = () =>
  new SetupFailure({
    reason: 'Expected exactly one ACTIVE B2C Registry application associated with this seller and Market',
  });

export const uniqueApplication = Effect.fn('StorefrontSetup.uniqueApplication')(function* unique(
  appId: string,
  page: (
    input: ListStorefrontApplicationsRequest,
  ) => Effect.Effect<typeof ListStorefrontApplicationsResponseSchema.Type, SetupFailure>,
) {
  let input: ListStorefrontApplicationsRequest = {};
  let match: ListedStorefrontApplication | undefined;
  while (true) {
    const { nextAfterStorefrontApplicationId, storefrontApplications } = yield* page(input);
    let last = input.afterStorefrontApplicationId;
    for (const application of storefrontApplications) {
      if (last !== undefined && application.storefrontApplicationId <= last) {
        return yield* invalid();
      }
      last = application.storefrontApplicationId;
      if (application.storefrontAppId === appId) {
        if (match !== undefined) {
          return yield* invalid();
        }
        match = application;
      }
    }
    if (nextAfterStorefrontApplicationId === undefined) {
      break;
    }
    if (storefrontApplications.length === 0 || last !== nextAfterStorefrontApplicationId) {
      return yield* invalid();
    }
    input = { afterStorefrontApplicationId: nextAfterStorefrontApplicationId };
  }
  if (match?.lifecycle !== 'ACTIVE' || !match.allowedChannels.includes('B2C')) {
    return yield* invalid();
  }
  return match.storefrontApplicationId;
});

/** Registry lists tenant applications, not sellers. Only Market can attest this seller's association. */
export const sellerAssociation = (
  { marketId, sellerId, storefrontAppId, tenantId }: StorefrontTarget,
  at: DateTime.Utc,
  catalog: CurrentMarketCatalogResponse,
) => {
  const { observedAt, scope } = catalog.completenessEvidence;
  if (
    scope.kind !== 'EXACT_PREDICATE' ||
    scope.predicateRef !== `commerce.market-catalog.current:v1:${tenantId}:${sellerId}:${DateTime.formatIso(at)}` ||
    DateTime.Order(observedAt, catalog.observedAt) !== 0 ||
    DateTime.Order(observedAt, at) < 0
  ) {
    return false;
  }
  const applies = (
    entry: Pick<
      CurrentMarketCatalogResponse['markets'][number],
      'effectivePeriod' | 'marketRef' | 'sellingLegalEntityRef'
    >,
  ) =>
    entry.marketRef.resourceId === marketId &&
    entry.marketRef.tenantId === tenantId &&
    entry.sellingLegalEntityRef.resourceId === sellerId &&
    entry.sellingLegalEntityRef.tenantId === tenantId &&
    DateTime.Order(entry.effectivePeriod.startsAt, at) <= 0 &&
    (entry.effectivePeriod.endsAt === undefined || DateTime.Order(at, entry.effectivePeriod.endsAt) < 0);
  const matches = catalog.markets.filter(
    (market) => applies(market) && market.lifecycle === 'ACTIVE' && market.channels.includes('B2C'),
  );
  const [definition] = matches;
  return (
    matches.length === 1 &&
    definition !== undefined &&
    catalog.associations.filter(
      (association) =>
        applies(association) &&
        association.storefrontRef.appId === storefrontAppId &&
        association.channel === 'B2C' &&
        association.marketDefinitionRevisionRef.resourceId === definition.definitionRevisionRef.resourceId,
    ).length === 1
  );
};

export const resolveStorefrontApplicationId = Effect.fn('StorefrontSetup.resolveApplication')(function* resolve(
  target: StorefrontTarget,
  session?: OperatorSession,
) {
  const issue = session ?? (yield* operatorSession(target));
  const applicationId = yield* uniqueApplication(target.storefrontAppId, (request) =>
    issue('storefront-registry').pipe(
      Effect.flatMap(({ authorization, correlation, options }) =>
        executeListStorefrontApplicationsWithAuthorization(request, authorization, correlation, options),
      ),
      Effect.mapError(() => new SetupFailure({ reason: 'Registry application list unavailable; check staff grants' })),
    ),
  );
  const { authorization, correlation, options } = yield* issue('commerce-market-catalog');
  const at = yield* DateTime.now;
  const catalog = yield* executeCurrentMarketCatalogWithAuthorization({ at }, authorization, correlation, options).pipe(
    Effect.mapError(() => new SetupFailure({ reason: 'Current Market catalog unavailable; check staff grants' })),
  );
  if (!sellerAssociation(target, at, catalog)) {
    return yield* invalid();
  }
  return applicationId;
});
