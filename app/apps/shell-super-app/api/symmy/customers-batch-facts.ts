import { CustomerProfileSourceRequestSchema } from '@app/commerce-customer-context/api/customer-profile-source';
import type { CustomerProfileSourceResponse } from '@app/commerce-customer-context/api/customer-profile-source';
import { SavedAddressSourceBindingsRequestSchema } from '@app/commerce-customer-context-contracts/saved-address-source-bindings';
import { executeSavedAddressSourceBindingsWithAuthorization } from '@app/commerce-customer-context-contracts/saved-address-source-bindings/client';
import { SourceContactPointsRequestSchema } from '@app/party-registry/apis/source-contact-points';
import { executeSourceContactPointsWithAuthorization } from '@app/party-registry/apis/source-contact-points/client';
import { symmyCustomerRecordProven, symmyCustomerSourceRecordId } from '@app/shared-contracts/symmy';
import type { SymmyRouteContextResponseSchema } from '@app/symmy-integration/api/symmy-route-context';
import { SymmyCustomerFactsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import type { SymmyCustomerFacts, SymmyCustomerRows } from '@app/symmy-integration/symmy-internal-contracts';
import { Duration, Effect, Match, Option, Redacted, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import { forEachOwnerRead } from './bounded-owner-reads.ts';
import { SymmyUnavailableProblemSchema, symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import { customerProfileFactsRead, readCustomerProfileFacts } from './customer-profile-facts.ts';
import type { SymmyProfileAuthority } from './customer-profile-facts.ts';
import { readCurrentCustomerProfileSource } from './membership-customer-facts.ts';
import {
  acquireSymmyReadAssertion,
  mapSymmyOwnerReadProblem,
  requireRouteCompany,
  requireRouteRead,
  symmyOwnerReadForbidden,
} from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

type RouteContext = typeof SymmyRouteContextResponseSchema.Type;
type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;
type CurrentItem = Extract<CustomerProfileSourceResponse, { readonly _tag: 'CURRENT' }>['item'];
const [currentRequestSchema] = CustomerProfileSourceRequestSchema.members;

const commerceModule = 'commerce.customer-context';
const commerceAudience = 'commerce-customer-context';
const partyModule = 'party.registry';
const partyAudience = 'party-registry';
const profileSourceRead = 'commerce.customer-context.api.customer-profile-source';
const contactPointsRead = 'party.registry.api.source-contact-points';
const addressBindingsRead = 'commerce.customer-context.api.saved-address-source-bindings';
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

interface CustomerReadContext {
  readonly admission: SymmyIngressAdmission;
  readonly authority: SymmyProfileAuthority;
  readonly legalEntityId: string;
  readonly tenantId: string;
}

/** The customer record the source already holds a current profile for. */
interface CurrentCustomer {
  readonly item: CurrentItem;
  readonly recordId: string;
}

const addressProfile = ({ profile }: CurrentItem) => {
  const { profileRef, subject } = profile;
  return subject.kind === 'COUNTERPARTY'
    ? { counterpartyRef: subject.counterpartyRef, kind: 'COUNTERPARTY', profileRef }
    : { kind: 'RETAIL', profileRef };
};

const readCurrentCustomer = Effect.fn('SymmyCustomerFacts.currentCustomer')(function* currentCustomer(
  context: CustomerReadContext,
  customerId: string,
  newRequestIdentifier: RequestIdentifier,
) {
  const recordId = yield* symmyCustomerSourceRecordId(customerId, digest);
  const request = yield* Schema.decodeUnknownEffect(currentRequestSchema)({
    ...context.authority,
    mode: 'CURRENT',
    recordId,
  }).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  if (
    !(yield* symmyCustomerRecordProven({ ...request, tenantId: context.tenantId }, customerId, recordId, digest).pipe(
      Effect.mapError(mapSymmyOwnerReadProblem),
    ))
  ) {
    return yield* unavailable();
  }
  const result = yield* readCurrentCustomerProfileSource(
    { admission: context.admission, legalEntityId: context.legalEntityId, request },
    newRequestIdentifier,
  );
  return yield* Match.value(result).pipe(
    // A new customer: everything it states is added.
    Match.tag('ABSENT', () => Effect.succeed(Option.none<CurrentCustomer>())),
    Match.tag('CURRENT', ({ item }) =>
      item.source.recordId === recordId && item.partyRef.tenantId === context.tenantId
        ? Effect.succeed(
            item.profile.state === 'ARCHIVED' ? Option.none<CurrentCustomer>() : Option.some({ item, recordId }),
          )
        : unavailable(),
    ),
    // Privacy currently refuses this customer: the request is refused whole and nothing of it is kept.
    Match.tag('REFUSED', () => Effect.fail(symmyOwnerReadForbidden)),
    Match.orElse(unavailable),
  );
});

const readContactPoints = Effect.fn('SymmyCustomerFacts.contactPoints')(function* contactPoints(
  context: CustomerReadContext,
  { item }: CurrentCustomer,
  newRequestIdentifier: RequestIdentifier,
) {
  const request = yield* Schema.decodeUnknownEffect(SourceContactPointsRequestSchema)({
    partyRef: item.partyRef,
    sourceReference: item.partySourceReference,
  }).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  const assertion = yield* acquireSymmyReadAssertion(context.admission, partyAudience, context.legalEntityId);
  const result = yield* executeSourceContactPointsWithAuthorization(
    request,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  // Not correlated to any record of the source: it wrote nothing there.
  return result.outcome === 'AVAILABLE'
    ? { contacts: result.contactPoints, ownsTaxIdentifier: result.ownsTaxIdentifier }
    : { contacts: [], ownsTaxIdentifier: false };
});

const readSavedAddresses = Effect.fn('SymmyCustomerFacts.savedAddresses')(function* savedAddresses(
  context: CustomerReadContext,
  { item }: CurrentCustomer,
  newRequestIdentifier: RequestIdentifier,
) {
  const request = yield* Schema.decodeUnknownEffect(SavedAddressSourceBindingsRequestSchema)({
    ...context.authority,
    occurrenceId: item.partySourceReference.occurrenceId,
    profile: addressProfile(item),
  }).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  const assertion = yield* acquireSymmyReadAssertion(context.admission, commerceAudience, context.legalEntityId);
  const result = yield* executeSavedAddressSourceBindingsWithAuthorization(
    request,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  return yield* Match.value(result).pipe(
    Match.tag('AVAILABLE', ({ addresses }) => Effect.succeed(addresses)),
    Match.tag('REFUSED', () => Effect.fail(symmyOwnerReadForbidden)),
    Match.exhaustive,
  );
});

/**
 * What the owners hold for every customer that already has a profile, read before the admission Action and never
 * accepted from the public body: the job writes only what differs.
 */
export const readSymmyCustomerFacts = Effect.fn('SymmyCustomersBatch.facts')(function* customerFacts(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly routeScope: RouteContext;
    readonly rows: SymmyCustomerRows;
  },
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<SymmyCustomerFacts, SymmyIngressProblem> {
  const { admission, routeScope, rows } = input;
  yield* requireRouteRead(routeScope, commerceModule, profileSourceRead);
  yield* requireRouteRead(routeScope, commerceModule, customerProfileFactsRead);
  yield* requireRouteRead(routeScope, partyModule, contactPointsRead);
  yield* requireRouteRead(routeScope, commerceModule, addressBindingsRead);
  const legalEntityId = yield* requireRouteCompany(routeScope);
  if (routeScope.sourceEntityKind === undefined) {
    return yield* unavailable();
  }
  const context: CustomerReadContext = {
    admission,
    authority: {
      issuer: routeScope.issuerId,
      mappingRevision: routeScope.sourceMappingVersion,
      namespace: routeScope.sourceNamespace,
      recordType: routeScope.sourceEntityKind,
      route: { id: routeScope.sourceRouteId, revision: routeScope.sourceRouteRevision },
    },
    legalEntityId,
    tenantId: routeScope.tenantId,
  };
  const current = (yield* forEachOwnerRead(rows, ({ customerId }) =>
    readCurrentCustomer(context, customerId, newRequestIdentifier),
  )).flatMap(Option.toArray);
  const held = yield* readCustomerProfileFacts(
    {
      admission,
      authority: context.authority,
      legalEntityId,
      profileRefs: current.map(({ item }) => item.profile.profileRef),
    },
    newRequestIdentifier,
  );
  const customers = yield* forEachOwnerRead(
    current,
    Effect.fn('SymmyCustomersBatch.customer')(function* oneCustomer(customer) {
      const { item, recordId } = customer;
      const facts = held.get(item.profile.profileRef.resourceId);
      const fact = {
        addresses: yield* readSavedAddresses(context, customer, newRequestIdentifier),
        ...(yield* readContactPoints(context, customer, newRequestIdentifier)),
        partyRef: item.partyRef,
        profile: addressProfile(item),
        recordId,
      };
      // An ICO staff or another source set is not this source's to end.
      const withIco =
        facts?.ico === undefined || facts.icoSetBySource !== true
          ? fact
          : { ...fact, ico: facts.ico, icoRevision: facts.icoRevision };
      return facts?.note === undefined ? withIco : { ...withIco, note: facts.note };
    }),
  );
  return yield* Schema.decodeUnknownEffect(Schema.toType(SymmyCustomerFactsSchema))({ customers }).pipe(
    Effect.mapError(mapSymmyOwnerReadProblem),
  );
});
