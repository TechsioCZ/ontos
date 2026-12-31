import { purchasingContextAt } from '../support/storefront-purchasing-context.fixture.ts';
/**
 * E29 #1954: Customer Context states the Purchasing Context of the holder a purchase-purpose context names, for
 * Availability acting for the storefront client. A Retail holder, a Counterparty Buyer and a Guest are each stated from
 * the owner's own records and the context verified at this use; a wrong candidate, Storefront, company or revoked right,
 * and every caller other than Availability acting for the managed storefront client, are refused.
 */
import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import type { ResolveCommerceMarketRequest } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';

import { DateTime, Effect, Option, Schema } from 'effect';

import { expect, it } from 'effect-rstest';

import { DurableCustomerProfileReadSchema } from '../../shared/apis/customer-profile-read.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import {
  isAvailabilityPurchaseCaller,
  purchasePurposePurchasingContextCalls,
  purchasePurposePurchasingContextRead,
  runPurchasePurposePurchasingContext,
} from '../../src/api/purchase-purpose-purchasing-context.read.ts';
import { purchasePurposeContextAuthority } from '../../src/services/purchase-purpose-context.service.ts';
import type { PurchasePurposeMarketEligibility } from '../../src/services/purchase-purpose-context.service.ts';
import { purchasePurposeOwnerRefOf } from '../../src/services/purchase-purpose-purchasing-context.service.ts';
import type { PurchasingContextRightsServices } from '../../src/services/storefront-purchasing-context.service.ts';
import { getVerticalRuntimeReads } from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { marketResolved } from '../support/purchase-purpose-market-fixtures.ts';
import { subjectRestrictionsFixture } from '../support/subject-restrictions-fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const NOW = 1_800_000_000_000;
const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const storefrontId = '40000000-0000-4000-8000-000000000001';
const marketId = '50000000-0000-4000-8000-000000000001';
const holderPrincipalId = '77777777-7777-4777-8777-777777777777';
const clientPrincipalId = '88888888-8888-4888-8888-888888888888';
const retailProfileId = '99999999-9999-4999-8999-999999999999';
const counterpartyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const counterpartyProfileId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const partyId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const sessionId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const digest = 'e'.repeat(64);
const setup = purchasingContextAt(NOW, 6);

const storefrontClient: OperationalScope = {
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'api-key:storefront-client',
  authenticationNamespaceId: Schema.decodeSync(AuthenticationNamespaceIdSchema)(STAFF_AUTHENTICATION_NAMESPACE_ID),
  authMethod: 'api_key',
  correlationId: 'purchasing-context',
  legalEntityId,
  principalId: clientPrincipalId,
  tenantId,
  trustedStorefrontId: storefrontId,
};
const relayedBy = (appId: string, subject: OperationalScope = storefrontClient) =>
  trustVerifiedGatewayPrincipalContext({ ...subject }, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: clientPrincipalId,
  });
const availabilityScope = relayedBy('availability');

const baseScope = {
  marketId,
  sellingLegalEntityId: legalEntityId,
  storefrontId,
  tenantId,
};
const claims = {
  Counterparty: {
    candidateDigest: digest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      ...baseScope,
      channelId: 'B2B',
      holder: {
        kind: 'PRINCIPAL',
        principalId: holderPrincipalId,
        purchasingSubject: { counterpartyResourceId: counterpartyId, kind: 'COUNTERPARTY' },
      },
    },
  },
  Guest: {
    candidateDigest: digest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      ...baseScope,
      channelId: 'B2C',
      holder: {
        continuity: {
          guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
          guestSessionRef: `ccc:guest-session:${sessionId}`,
        },
        kind: 'GUEST',
      },
    },
  },
  Retail: {
    candidateDigest: digest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      ...baseScope,
      channelId: 'B2C',
      holder: {
        kind: 'PRINCIPAL',
        principalId: holderPrincipalId,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: retailProfileId },
      },
    },
  },
} as const satisfies Record<string, PurchasePurposeContextRequest>;
type HolderName = keyof typeof claims;

const profileRead = (kind: 'COUNTERPARTY' | 'RETAIL', state: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE') =>
  Schema.decodeUnknownEffect(DurableCustomerProfileReadSchema)({
    _tag: 'PROFILE_AVAILABLE',
    completeness: 'FULL',
    profile: {
      createdAt: '2026-01-01T00:00:00.000Z',
      kind,
      profileRef:
        kind === 'RETAIL'
          ? {
              moduleId: 'commerce.customer-context',
              resourceId: retailProfileId,
              resourceType: 'commerce.customer-context.retail-customer-profile',
              tenantId,
            }
          : {
              moduleId: 'commerce.customer-context',
              resourceId: counterpartyProfileId,
              resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
              tenantId,
            },
      revision: 4,
      state,
      stateChangedAt: '2026-01-01T00:00:00.000Z',
      subject:
        kind === 'RETAIL'
          ? {
              kind: 'RETAIL',
              partyRef: {
                moduleId: 'party.registry',
                resourceId: partyId,
                resourceType: 'party.registry.party',
                tenantId,
              },
              sellingLegalEntityRef: {
                moduleId: 'core.identity',
                resourceId: legalEntityId,
                resourceType: 'core.identity.legal-entity',
                tenantId,
              },
            }
          : {
              counterpartyRef: {
                moduleId: 'party.registry',
                resourceId: counterpartyId,
                resourceType: 'party.registry.counterparty',
                tenantId,
              },
              kind: 'COUNTERPARTY',
            },
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    provenance: [],
    unavailableSections: [],
  }).pipe(Effect.orDie);

type ProfileRead = PurchasingContextRightsServices['profiles']['readProfile'];
const holderRights = (read: ProfileRead): ((principalId: string) => PurchasingContextRightsServices) => {
  const unused = Effect.die('Customer Context states a holder from its profile record alone');
  return () => ({
    counterparty: { readSubjects: () => unused },
    guestSessions: { read: () => unused },
    profiles: { readProfile: read },
    retail: { readSubjects: () => unused },
  });
};

const rights = (held: boolean) => ({
  counterparty: () => Effect.succeed(held ? ('ALLOWED' as const) : ('PERMISSION_NOT_HELD' as const)),
  guestSession: () =>
    Effect.succeed(
      held
        ? Option.some({ expiresAt: NOW + 3_600_000, issuedAt: NOW - 1000, revision: 1, revoked: false })
        : Option.none(),
    ),
  retail: () => Effect.succeed(held ? ('ALLOWED' as const) : ('PERMISSION_NOT_HELD' as const)),
});
const eligible: PurchasePurposeMarketEligibility = { verify: () => Effect.succeed('ELIGIBLE') };
const authorityFor = (held: boolean, principalId = holderPrincipalId) =>
  purchasePurposeContextAuthority(
    { market: eligible, rights: rights(held) },
    { legalEntityId, principalId, relayedShopCustomer: false, storefrontId, tenantId },
  );
const issuedRef = (claim: PurchasePurposeContextRequest) =>
  Effect.gen(function* issueFor() {
    const outcome = yield* authorityFor(true).issue(claim);
    return 'contextRef' in outcome ? outcome.contextRef : '';
  });

interface Options {
  readonly held?: boolean;
  readonly profile?: ProfileRead;
  readonly profileId?: Option.Option<string>;
  readonly scope?: OperationalScope;
}

/** The Read as Availability calls it: the Market is scripted at its published boundary, every owner fact is the owner's. */
const ask = (
  name: HolderName,
  contextRef: string,
  claim: PurchasePurposeContextRequest = claims[name],
  options: Options = {},
) => {
  const standIn = makeExecutionStandIn(purchasePurposePurchasingContextCalls, {
    answers: {
      resolveMarket: (_request: ResolveCommerceMarketRequest) =>
        Effect.succeed({
          _tag: 'Ok' as const,
          value: marketResolved(
            { sellingLegalEntityId: legalEntityId, tenantId },
            marketId,
            'EXPLICIT',
            claim.scope.channelId,
          ),
        }),
    },
    operationAt: DateTime.makeUnsafe(NOW),
    services: () => ({
      authorityWith: () => authorityFor(false),
      counterpartyProfile: () => Effect.succeed(options.profileId ?? Option.some(counterpartyProfileId)),
      holderRights: holderRights(
        options.profile ?? (() => profileRead(name === 'Counterparty' ? 'COUNTERPARTY' : 'RETAIL')),
      ),
      subjectRestrictions: subjectRestrictionsFixture({ sellerId: legalEntityId, tenantId }, 'ACTIVE'),
      verifierAuthorityWith: () => authorityFor(options.held ?? true),
    }),
  });
  return runPurchasePurposePurchasingContext(
    { contextRef, request: claim },
    {
      access: {},
      call: standIn.call,
      execution: {
        compositionRevision: 'composition-revision-1',
        identity: RequestExecutionSchema.make({ via: 'person' }),
        operationKey: 'commerce.customer-context.api.purchase-purpose-purchasing-context',
        owningModuleKey: 'commerce.customer-context',
      },
      readKey: 'commerce.customer-context.api.purchase-purpose-purchasing-context',
      scope: options.scope ?? availabilityScope,
      transaction: standIn.transaction,
    },
  );
};

const holders = ['Retail', 'Counterparty', 'Guest'] as const;

for (const name of holders) {
  it.effect(`states the purchasing context of a ${name} holder from the owner facts, bound to the candidate`, () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* statesHolder() {
          const contextRef = yield* issuedRef(claims[name]);
          const { evidence, result } = yield* ask(name, contextRef);
          expect(result.outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
          expect(evidence.resultCount).toBe(1);
          if (result.outcome !== 'PURCHASE_CONTEXT_VERIFIED') {
            return;
          }
          const ownerRef = purchasePurposeOwnerRefOf(contextRef);
          // The sealed reference is never restated; its digest is the owner reference of the answer.
          expect(JSON.stringify(result)).not.toContain(contextRef);
          expect(result.evidence).toMatchObject({
            ownerRef,
            ownerRevisionRef: 'purchase-purpose.v1',
            verificationRef: `${ownerRef}:PREPARE:${digest}`,
            verifiedScope: { channelId: claims[name].scope.channelId, legalEntityId, marketId, tenantId },
          });
          expect(result.request.purchasingContext).toMatchObject({
            channelId: claims[name].scope.channelId,
            contextRef: ownerRef,
            marketId,
            sellingLegalEntityId: legalEntityId,
          });
          if (name === 'Guest') {
            expect(result.request.actor).toStrictEqual({ kind: 'GUEST' });
            expect(result.evidence.subjectAuthority).toMatchObject({
              guestEvidenceAuthorityRef: `ccc:guest-evidence:${sessionId}`,
              kind: 'GUEST',
            });
            return;
          }
          expect(result.request.actor).toStrictEqual({
            kind: 'AUTHENTICATED_CUSTOMER',
            principalId: holderPrincipalId,
          });
          expect(result.request.subject).toMatchObject(
            name === 'Retail'
              ? { authorizationSubject: { kind: 'RETAIL' }, profileRef: { resourceId: retailProfileId } }
              : {
                  authorizationSubject: { counterpartyRef: { resourceId: counterpartyId }, kind: 'COUNTERPARTY' },
                  profileRef: {
                    resourceId: counterpartyProfileId,
                    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
                  },
                },
          );
          expect(result.evidence.subjectAuthority).toMatchObject({
            actorPrincipalId: holderPrincipalId,
            kind: 'PROFILE',
            partyAuthorityRef: name === 'Retail' ? partyId : counterpartyId,
            subjectAuthorityRef: name === 'Retail' ? retailProfileId : counterpartyProfileId,
            subjectAuthorityRevisionRef: '4',
          });
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );
}

for (const name of holders) {
  it.effect(`refuses a wrong candidate, Storefront, company, operation or revoked right for a ${name} holder`, () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* refuses() {
          const claim = claims[name];
          const contextRef = yield* issuedRef(claim);
          const label = ({ result }: Effect.Success<ReturnType<typeof ask>>) =>
            result.outcome === 'PURCHASE_CONTEXT_NOT_CURRENT' ? result.reason : result.outcome;
          expect(label(yield* ask(name, contextRef, { ...claim, candidateDigest: 'd'.repeat(64) }))).toBe('MISMATCH');
          expect(label(yield* ask(name, contextRef, { ...claim, operation: 'READ' }))).toBe('MISMATCH');
          // Another company is not the trusted one: the claim never reaches an owner fact.
          expect(
            label(
              yield* ask(name, contextRef, {
                ...claim,
                scope: { ...claim.scope, sellingLegalEntityId: '22222222-2222-4222-8222-222222222223' },
              }),
            ),
          ).toBe('MISMATCH');
          expect(label(yield* ask(name, contextRef, claim, { held: false }))).toBe('NOT_AUTHORIZED');
          // Another Storefront than the operation's own is refused before any owner is asked.
          const refusedStorefront = yield* ask(name, contextRef, {
            ...claim,
            scope: { ...claim.scope, storefrontId: '40000000-0000-4000-8000-000000000002' },
          }).pipe(Effect.flip);
          expect(refusedStorefront).toMatchObject({ code: 'read_permission_denied' });
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );
}

it.effect('refuses a holder whose profile is no longer ACTIVE and one that cannot be read, never stating another', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* profileRecord() {
        const contextRef = yield* issuedRef(claims.Retail);
        const suspended = yield* ask('Retail', contextRef, claims.Retail, {
          profile: () => profileRead('RETAIL', 'SUSPENDED'),
        });
        expect(suspended.result).toStrictEqual({ outcome: 'PURCHASE_CONTEXT_NOT_CURRENT', reason: 'NOT_AUTHORIZED' });
        const down = yield* ask('Retail', contextRef, claims.Retail, {
          profile: () => Effect.fail(new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'down' })),
        });
        expect(down.result).toMatchObject({ outcome: 'PURCHASE_CONTEXT_UNAVAILABLE', retryable: true });
        // A Retail profile of another Party record than the claimed profile is not stated for the holder.
        const counterpartyRef = yield* issuedRef(claims.Counterparty);
        const noProfile = yield* ask('Counterparty', counterpartyRef, claims.Counterparty, {
          profileId: Option.none(),
        });
        expect(noProfile.result).toStrictEqual({ outcome: 'PURCHASE_CONTEXT_NOT_CURRENT', reason: 'NOT_AUTHORIZED' });
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('answers the same shape for the three holders, so the decision rests on one contract', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* commonContract() {
        const keys = [];
        for (const name of holders) {
          const { result } = yield* ask(name, yield* issuedRef(claims[name]));
          keys.push(Object.keys(result).toSorted());
        }
        expect(keys[0]).toStrictEqual(keys[1]);
        expect(keys[1]).toStrictEqual(keys[2]);
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

it.effect('refuses every caller other than Availability acting for the managed storefront client', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* callers() {
        const contextRef = yield* issuedRef(claims.Retail);
        const refused = (scope: OperationalScope) =>
          ask('Retail', contextRef, claims.Retail, { scope }).pipe(Effect.flip);
        // another owner acting for the storefront client, the edge itself, and no relayed actor at all
        for (const appId of ['commerce-cart', 'pricing', 'assortment', 'tax', 'commerce-storefront-api']) {
          expect(yield* refused(relayedBy(appId))).toMatchObject({ code: 'read_permission_denied' });
        }
        expect(yield* refused(storefrontClient)).toMatchObject({ code: 'read_permission_denied' });
        // a customer session, relayed by Availability, is not the storefront client
        const customerSession: OperationalScope = {
          ...storefrontClient,
          authenticationNamespaceId: yield* Schema.decodeEffect(AuthenticationNamespaceIdSchema)(
            COMMERCE_AUTHENTICATION_NAMESPACE_ID,
          ),
          authMethod: 'session',
          principalId: holderPrincipalId,
        };
        expect(yield* refused(relayedBy('availability', customerSession))).toMatchObject({
          code: 'read_permission_denied',
        });
        expect(isAvailabilityPurchaseCaller(availabilityScope)).toBe(true);
        expect(isAvailabilityPurchaseCaller(relayedBy('availability', customerSession))).toBe(false);
      }).pipe(Effect.provideContext(services)),
    ),
  ),
);

const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({
      callers: Schema.Array(Schema.String),
      subject: Schema.String,
      subjectWorkloads: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

it('admits exactly Availability, acting for the storefront client, and no other owner, to the read', () => {
  expect(purchasePurposePurchasingContextRead.descriptor.accessActor).toMatchObject({
    callers: ['availability'],
    subject: 'identity',
    subjectWorkloads: ['commerce.storefront-client'],
  });
  const reads = getVerticalRuntimeReads(commerceCustomerContextRegistration).flatMap(({ descriptor }) =>
    Option.match(decodeActorOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.includes('availability') ? [entrypoint.entrypointKey] : [],
    }),
  );
  // Availability's older display resolution and its verification of the context; this read is the only other.
  expect(reads.toSorted()).toStrictEqual([
    'commerce.customer-context.api.purchase-purpose-purchasing-context',
    'commerce.customer-context.api.purchasing-context-resolution',
    'commerce.customer-context.api.verify-purchase-purpose-context',
  ]);
  const admittedByThisRead = getVerticalRuntimeReads(commerceCustomerContextRegistration).filter(({ descriptor }) =>
    Option.match(decodeActorOperation(descriptor), {
      onNone: () => false,
      onSome: ({ entrypoint }) =>
        entrypoint.entrypointKey === 'commerce.customer-context.api.purchase-purpose-purchasing-context',
    }),
  );
  expect(admittedByThisRead).toHaveLength(1);
});
