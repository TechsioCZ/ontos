import { CustomerProfileSourceRequestSchema } from '@app/commerce-customer-context/api/customer-profile-source';
import type { CustomerProfileSourceResponse } from '@app/commerce-customer-context/api/customer-profile-source';
import { executePriceGroupSourceAssociationsWithAuthorization } from '@app/price-group-catalog/api/client';
import {
  projectCurrentMembershipCustomer,
  symmyCustomerRecordProven,
  symmyCustomerSourceRecordId,
} from '@app/shared-contracts/symmy';
import type { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { executeSymmyRouteContextWithAuthorization } from '@app/symmy-integration/api/symmy-route-context/client';
import { SymmyPriceListCustomersFactsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import type {
  SymmyGroupCustomerRows,
  SymmyPriceListCustomersFacts,
} from '@app/symmy-integration/symmy-internal-contracts';
import { Duration, Effect, Match, Option, Redacted, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import { forEachOwnerRead } from './bounded-owner-reads.ts';
import { customerProfileFactsRead, readCustomerProfileFacts } from './customer-profile-facts.ts';
import { readCurrentCustomerProfileSource } from './membership-customer-facts.ts';
import { SymmyUnavailableProblemSchema, symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import { resolveSymmyOwnerReleaseBase } from './owner-release-transport.ts';
import {
  acquireSymmyReadAssertion,
  mapSymmyOwnerReadProblem,
  priceGroupCatalogAudience,
  requireRouteCompany,
  requireRouteRead,
  symmyOwnerReadForbidden,
} from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

type RouteContext = typeof SymmyRouteContextResponseSchema.Type;
type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;
type CurrentProfile = Extract<CustomerProfileSourceResponse, { readonly _tag: 'CURRENT' }>;
const [currentRequestSchema] = CustomerProfileSourceRequestSchema.members;
type CurrentRequest = typeof currentRequestSchema.Type;

const profileSourceRead = 'commerce.customer-context.api.customer-profile-source';
const commerceModule = 'commerce.customer-context';
const priceGroupModule = 'pricing.price-group-catalog';
const associationsRead = 'pricing.price-group-catalog.api.price-group-source-associations';
const unavailable = () => Effect.fail(symmyUnavailableProblem);
const digest = (value: string) =>
  Effect.tryPromise({
    catch: (cause) =>
      Object.defineProperty(SymmyUnavailableProblemSchema.make(symmyUnavailableProblem), 'cause', { value: cause }),
    try: globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle, 'SHA-256', new TextEncoder().encode(value)),
  }).pipe(
    Effect.timeoutOrElse({ duration: Duration.seconds(2), orElse: unavailable }),
    Effect.map((bytes) => Hex.encode(new Uint8Array(bytes))),
  );

/**
 * The price group the ERP's code names, among those the price list routes' own source created. An unknown code and a
 * list of another source get the one refusal, so no list is revealed.
 */
const readPriceListGroup = Effect.fn('SymmyPriceListCustomers.priceGroup')(function* priceGroup(
  input: { readonly admission: SymmyIngressAdmission; readonly code: string; readonly routeScope: RouteContext },
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission, code, routeScope } = input;
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(admission.apiBaseUrl, 'symmy-integration');
  // The price lists have their own source route. It is read with the original credential and no other route proof,
  // so the owner read of the customers and the final Action stay bound to the admitted route.
  const scope = yield* executeSymmyRouteContextWithAuthorization(
    { routeKey: 'priceLists' },
    `Bearer ${Redacted.value(admission.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl, compositionRevision: admission.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  if (scope.tenantId !== routeScope.tenantId) {
    return yield* unavailable();
  }
  yield* requireRouteRead(scope, priceGroupModule, associationsRead);
  const assertion = yield* acquireSymmyReadAssertion(admission, priceGroupCatalogAudience);
  const routeId = scope.sourceRouteId ?? scope.routeId;
  const { associations, count } = yield* executePriceGroupSourceAssociationsWithAuthorization(
    { issuer: scope.issuerId, limit: 2, namespace: scope.sourceNamespace, offset: 0, recordKey: code, routeId },
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  const [association, another] = associations;
  if (association === undefined) {
    return yield* Effect.fail(symmyOwnerReadForbidden);
  }
  // One record key names one group of this route's own source, in this tenant. Anything else is not an answer to
  // act on.
  return another === undefined &&
    count === 1 &&
    association.sourceCorrelation.recordKey === code &&
    association.sourceCorrelation.issuer === scope.issuerId &&
    association.sourceCorrelation.namespace === scope.sourceNamespace &&
    association.sourceCorrelation.routeId === routeId &&
    association.priceGroupRef.tenantId === routeScope.tenantId
    ? association.priceGroupRef
    : yield* unavailable();
});

/** The fact before its assignment is read; the owner schema of the facts checks every other field. */
interface ProfileFact {
  readonly profile: CurrentProfile['item']['profile']['profileRef'];
}

/** What the assignment needs from a current profile; the owner's answer is checked before it is trusted. */
const currentProfileFact = (
  request: CurrentRequest,
  tenantId: string,
  current: CurrentProfile,
): Effect.Effect<Option.Option<ProfileFact>, typeof symmyUnavailableProblem> => {
  const projection = projectCurrentMembershipCustomer(request, tenantId, current, Option.some);
  if (projection.status !== 'CURRENT') {
    return projection.status === 'INACTIVE' ? Effect.succeed(Option.none<ProfileFact>()) : unavailable();
  }
  const { profile } = current.item;
  const { mode: _mode, ...record } = request;
  const common = {
    ...record,
    processingKind: projection.fact.processingKind,
    profile: profile.profileRef,
    profileRevision: profile.revision,
  };
  return Effect.succeed(
    Option.some(
      profile.subject.kind === 'COUNTERPARTY'
        ? { ...common, counterpartyRef: profile.subject.counterpartyRef }
        : common,
    ),
  );
};

/** Current owner evidence is read before the admission Action, never accepted from the public body. */
export const readSymmyPriceListCustomersFacts = Effect.fn('SymmyPriceListCustomers.facts')(function* listFacts(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly code: string;
    readonly routeScope: RouteContext;
    readonly rows: SymmyGroupCustomerRows;
  },
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<SymmyPriceListCustomersFacts, SymmyIngressProblem> {
  const { admission, routeScope, rows } = input;
  if (routeScope.replayIdempotencyDigest !== undefined) {
    return yield* unavailable();
  }
  yield* requireRouteRead(routeScope, commerceModule, profileSourceRead);
  yield* requireRouteRead(routeScope, commerceModule, customerProfileFactsRead);
  const legalEntityId = yield* requireRouteCompany(routeScope);
  if (routeScope.sourceEntityKind === undefined) {
    return yield* unavailable();
  }
  const priceGroupRef = yield* readPriceListGroup(input, newRequestIdentifier);
  const authority = {
    issuer: routeScope.issuerId,
    mappingRevision: routeScope.sourceMappingVersion,
    namespace: routeScope.sourceNamespace,
    recordType: routeScope.sourceEntityKind,
    route: { id: routeScope.sourceRouteId, revision: routeScope.sourceRouteRevision },
  };
  const found = yield* forEachOwnerRead(
    rows,
    Effect.fn('SymmyPriceListCustomers.currentCustomer')(function* currentCustomer({ customerId }) {
      // The customer intake names the customer by the same record: one rule, shared by both.
      const recordId = yield* symmyCustomerSourceRecordId(customerId, digest);
      const request = yield* Schema.decodeUnknownEffect(currentRequestSchema)({
        ...authority,
        mode: 'CURRENT',
        recordId,
      }).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      if (
        !(yield* symmyCustomerRecordProven(
          { ...request, tenantId: routeScope.tenantId },
          customerId,
          recordId,
          digest,
        ).pipe(Effect.mapError(mapSymmyOwnerReadProblem)))
      ) {
        return yield* unavailable();
      }
      const result = yield* readCurrentCustomerProfileSource(
        { admission, legalEntityId, request },
        newRequestIdentifier,
      );
      return yield* Match.value(result).pipe(
        // The owner names no profile for the record: its item is refused alone.
        Match.tag('ABSENT', () => Effect.succeed(Option.none<ProfileFact>())),
        Match.tag('CURRENT', (current) => currentProfileFact(request, routeScope.tenantId, current)),
        // Privacy currently refuses this customer: the request is refused whole and nothing of it is kept.
        Match.tag('REFUSED', () => Effect.fail(symmyOwnerReadForbidden)),
        Match.orElse(unavailable),
      );
    }),
  );
  const profiles = found.flatMap(Option.toArray);
  const held = yield* readCustomerProfileFacts(
    { admission, authority, legalEntityId, profileRefs: profiles.map(({ profile }) => profile) },
    newRequestIdentifier,
  );
  return yield* Schema.decodeUnknownEffect(Schema.toType(SymmyPriceListCustomersFactsSchema))({
    priceGroupRef,
    profiles: profiles.map((fact) => {
      const assignment = held.get(fact.profile.resourceId)?.priceGroupAssignment;
      return assignment === undefined ? fact : { ...fact, priceGroupAssignment: assignment };
    }),
  }).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
});
