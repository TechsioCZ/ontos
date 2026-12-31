import { ReadHandlerUnavailable, ScopedRoutineInvocationError, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { MarketSubjectRestrictionsCurrentResponseSchema } from '@app/customer-market-retirement-contracts/market-subject-restrictions-current';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { Context, ConfigProvider, DateTime, Duration, Effect, Layer, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { Base64 } from 'effect/encoding';
import { describe, expect, it } from 'effect-rstest';

import { CustomerPriceGroupResolutionRequestSchema } from '../../shared/apis/customer-price-group-resolution.ts';
import { CommerceCustomerProfileTargetSchema } from '../../shared/domain/price-group-contracts.ts';
import { CurrentPurchaseCurrencyPolicySetSchema } from '../../shared/domain/customer-commerce-policy-administration.ts';
import {
  NoUsablePurchaseCurrency,
  PurchaseCurrencySelectedSchema,
  selectPurchaseCurrency,
} from '../../shared/domain/purchase-currency-resolution.ts';
import { composeCurrentPurchaseCurrencyPolicy } from '../../src/integrations/purchase-currency-policy.ts';
import { restrictionsAdmitMarket } from '../../src/services/market-subject-restrictions.service.ts';
import { resolveCustomerPriceGroup } from '../../src/api/customer-price-group-resolution.read.ts';
import { DurableCustomerProfileReadSchema } from '../../shared/apis/customer-profile-read.ts';
import { PortalAccessSubjectsResponseSchema } from '../../shared/apis/portal-access-subjects.ts';
import { PortalCounterpartySubjectsResponseSchema } from '../../shared/apis/portal-counterparty-subjects.ts';
import { PricingPurchaseContextVerificationRequestSchema } from '../../shared/apis/pricing-purchase-context-verification.ts';
import { commerceCustomerContextProductionPricingAuthorityLive } from '../../api/commerce-customer-context-production-layers.ts';
import {
  makePricingPurchaseContextVerificationServices,
  PricingPurchaseContextVerification,
  pricingPurchaseContextProductionPreflight,
  pricingPurchaseContextVerificationLive,
} from '../../src/services/pricing-purchase-context-owner-authority.ts';
import {
  NO_SUBJECT_YET_CURRENCY_SUBJECT,
  reselectDisplayCurrency,
} from '../../src/services/display-purchase-currency.service.ts';
import type {
  CurrencyPolicyDecision,
  PurchaseCurrencySubject,
} from '../../shared/domain/purchase-currency-resolution.ts';
import {
  openPurchasingContextReference,
  purchasingContextKey,
  sealPurchasingContextReference,
} from '../../src/services/purchasing-context-reference.service.ts';
import type { PurchasingContextFacts } from '../../src/services/purchasing-context-reference.service.ts';
import {
  displayContextVerificationRouter,
  issuedPurchasingContext,
  purchasingContextSubject,
  storefrontPurchasingContextAuthority,
} from '../../src/services/storefront-purchasing-context.service.ts';
import type { PurchasingContextRightsServices } from '../../src/services/storefront-purchasing-context.service.ts';
import { storefrontPurchasingContextOperation } from '../../shared/apis/storefront-purchasing-context.ts';
import { customerPurchasingContextOperation } from '../../shared/apis/customer-purchasing-context.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const storefrontAppId = 'shop-one';
const principalId = '33333333-3333-4333-8333-333333333333';
const marketId = '44444444-4444-4444-8444-444444444444';
const profileId = '55555555-5555-4555-8555-555555555555';

const configuration = (byte: number) =>
  ConfigProvider.fromUnknown({
    ONTOS_PURCHASING_CONTEXT_KEY: Base64.encode(Uint8Array.from({ length: 32 }, () => byte)),
  });
const configured = Layer.mergeAll(ConfigProvider.layer(configuration(7)), nodeCryptoLayer);
const setup = Layer.build(configured);
const binding = { sellingLegalEntityId: legalEntityId, storefrontAppId, tenantId };

const factsAt = (
  now: number,
  audience: PurchasingContextFacts['audience'],
  extra: Partial<PurchasingContextFacts> = {},
): PurchasingContextFacts => ({
  audience,
  channel: 'B2C',
  currencyCode: 'CZK',
  expiresAt: now + 300_000,
  issuedAt: now,
  marketId,
  nonce: 'AAAAAAAAAAAAAAAAAAAAAA',
  principalId,
  ...extra,
});

const scope = (
  overrides: { readonly principalId?: string; readonly trustedStorefrontId?: string } = {},
): OperationalScope =>
  Object.assign(
    Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      authBindingId: '66666666-6666-4666-8666-666666666666',
      authContextRef: 'api-key:test',
      authenticationNamespaceId: 'ontos.better-auth.primary',
      authMethod: 'api_key',
      legalEntityId,
      principalId: overrides.principalId ?? principalId,
      tenantId,
      trustedStorefrontId: overrides.trustedStorefrontId ?? storefrontAppId,
    }),
    { correlationId: 'correlation-one' },
  );

const retailSubjects = (state: 'ACTIVE' | 'SUSPENDED') =>
  Schema.decodeUnknownEffect(PortalAccessSubjectsResponseSchema)({
    _tag: 'SUBJECTS_AVAILABLE',
    retailProfiles: [
      {
        profileRef: {
          moduleId: 'commerce.customer-context',
          resourceId: profileId,
          resourceType: 'commerce.customer-context.retail-customer-profile',
          tenantId,
        },
        state,
      },
    ],
  }).pipe(Effect.orDie);
const noCounterparties = Schema.decodeUnknownEffect(PortalCounterpartySubjectsResponseSchema)({
  _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE',
  counterparties: [],
}).pipe(Effect.orDie);

const partyId = '77777777-7777-4777-8777-777777777777';
const retailProfileRead = (state: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE', revision = 4) =>
  Schema.decodeUnknownEffect(DurableCustomerProfileReadSchema)({
    _tag: 'PROFILE_AVAILABLE',
    completeness: 'FULL',
    profile: {
      createdAt: '2026-01-01T00:00:00.000Z',
      kind: 'RETAIL',
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: profileId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
      revision,
      state,
      stateChangedAt: '2026-01-01T00:00:00.000Z',
      subject: {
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
      },
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    provenance: [],
    unavailableSections: [],
  }).pipe(Effect.orDie);

const counterpartyProfileRead = (counterpartyId: string) =>
  Schema.decodeUnknownEffect(DurableCustomerProfileReadSchema)({
    _tag: 'PROFILE_AVAILABLE',
    completeness: 'FULL',
    profile: {
      createdAt: '2026-01-01T00:00:00.000Z',
      kind: 'COUNTERPARTY',
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: profileId,
        resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
        tenantId,
      },
      revision: 2,
      state: 'ACTIVE',
      stateChangedAt: '2026-01-01T00:00:00.000Z',
      subject: {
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

const rights = (state: 'ACTIVE' | 'SUSPENDED' = 'ACTIVE'): PurchasingContextRightsServices => ({
  counterparty: { readSubjects: () => noCounterparties },
  guestSessions: { read: () => Effect.succeedNone },
  profiles: { readProfile: () => retailProfileRead() },
  retail: { readSubjects: () => retailSubjects(state) },
});

const issue = Effect.fn(function* issueContext(
  audience: PurchasingContextFacts['audience'],
  extra: Partial<PurchasingContextFacts> = {},
) {
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const key = yield* purchasingContextKey;
  const facts = factsAt(now, audience, extra);
  const contextRef = yield* sealPurchasingContextReference(key, binding, facts);
  const issued = issuedPurchasingContext(facts, contextRef, tenantId);
  const request = yield* Schema.decodeUnknownEffect(PricingPurchaseContextVerificationRequestSchema)({
    actor: audience === 'GUEST' ? { kind: 'GUEST' } : { kind: 'AUTHENTICATED_CUSTOMER', principalId },
    operationTime: DateTime.formatIso(DateTime.makeUnsafe(now)),
    purchasingContext: {
      channelId: facts.channel,
      contextRef,
      contextRevision: issued.contextRevision,
      marketId: facts.marketId,
      sellingLegalEntityId: legalEntityId,
    },
    subject: issued.subject,
    tenantId,
  });
  return { contextRef, facts, key, request };
});

const verifiedScope = { callingPrincipalId: principalId, legalEntityId, tenantId };
const verify = (
  services: PurchasingContextRightsServices,
  trusted: OperationalScope,
  request: typeof PricingPurchaseContextVerificationRequestSchema.Type,
) =>
  makePricingPurchaseContextVerificationServices(storefrontPurchasingContextAuthority(services, trusted)).verify(
    request,
    verifiedScope,
  );

describe('storefront purchasing context (ADR-0036)', () => {
  it.effect('opens a reference only for the scope it was sealed for and only unaltered', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* opensOwnReference() {
          const { contextRef, facts, key } = yield* issue('RETAIL', { profileId });
          expect(contextRef.length).toBeLessThanOrEqual(300);
          expect(yield* openPurchasingContextReference(key, binding, contextRef)).toEqual(Option.some(facts));
          for (const other of [
            { ...binding, tenantId: legalEntityId },
            { ...binding, sellingLegalEntityId: tenantId },
            { ...binding, storefrontAppId: 'shop-two' },
          ]) {
            expect(yield* openPurchasingContextReference(key, other, contextRef)).toEqual(Option.none());
          }
          const altered = contextRef.replace('.CZK.', '.EUR.');
          expect(yield* openPurchasingContextReference(key, binding, altered)).toEqual(Option.none());
          const otherKey = yield* purchasingContextKey.pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, configuration(8)),
          );
          expect(yield* openPurchasingContextReference(otherKey, binding, contextRef)).toEqual(Option.none());
        }).pipe(Effect.provideContext(services)),
      ),
    ),
  );

  it.effect('verifies a Guest context for the storefront it was issued to, until it expires', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* verifiesGuest() {
          const { contextRef, request } = yield* issue('GUEST');
          const verified = yield* verify(rights(), scope(), request);
          expect(verified.outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
          expect((yield* verify(rights(), scope({ trustedStorefrontId: 'shop-two' }), request)).outcome).toBe(
            'PURCHASE_CONTEXT_MISMATCH',
          );
          expect((yield* verify(rights(), scope({ principalId: profileId }), request)).outcome).toBe(
            'PURCHASE_CONTEXT_MISMATCH',
          );
          const resolved = yield* storefrontPurchasingContextAuthority(rights(), scope()).resolve({ contextRef });
          expect(resolved.pipe(Option.map(({ request: rebuilt }) => rebuilt.subject))).toEqual(
            Option.some(request.subject),
          );
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('names an anonymous display context as display-only, never as a Guest session or owner proof', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* namesWhatItIs() {
          const { contextRef, facts, request } = yield* issue('GUEST');
          const issued = issuedPurchasingContext(facts, contextRef, tenantId);
          const refs = JSON.stringify(issued).match(/"ccc:[^"]*"/gu) ?? [];
          expect(refs.length).toBeGreaterThan(0);
          for (const ref of refs.filter((candidate) => candidate !== `"${contextRef}"`)) {
            expect(ref).toContain('ccc:display-only:');
          }
          expect(JSON.stringify(issued)).not.toMatch(/ccc:storefront:(?:session|evidence)/u);
          const verified = yield* verify(rights(), scope(), request);
          expect(JSON.stringify(verified)).not.toMatch(/ccc:storefront:(?:session|evidence)/u);
          expect(verified).toMatchObject({
            evidence: {
              subjectAuthority: {
                guestEvidenceAuthorityRef: expect.stringContaining('self-issued-no-owner-authority'),
                guestSessionAuthorityRef: expect.stringContaining('self-issued-no-owner-authority'),
                kind: 'GUEST',
              },
              verificationRef: expect.stringContaining('ccc:display-only:'),
            },
            outcome: 'PURCHASE_CONTEXT_VERIFIED',
          });
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('refuses a context presented for another Market, channel, company or Tenant, and accepts a fresh one', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* refusesForeignScope() {
          const { request } = yield* issue('GUEST');
          expect((yield* verify(rights(), scope(), request)).outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
          const presented = (change: Partial<typeof request.purchasingContext>) => ({
            ...request,
            purchasingContext: { ...request.purchasingContext, ...change },
          });
          for (const foreign of [
            presented({ marketId: profileId }),
            presented({ channelId: 'B2B' }),
            presented({ sellingLegalEntityId: tenantId }),
            yield* Schema.decodeUnknownEffect(PricingPurchaseContextVerificationRequestSchema)({
              ...request,
              tenantId: legalEntityId,
            }),
          ]) {
            expect((yield* verify(rights(), scope(), foreign)).outcome).toBe('PURCHASE_CONTEXT_MISMATCH');
          }
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('verifies a Guest session context from the owner record, and refuses one that is not Current', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* verifiesGuestSession() {
          const guestSessionId = '99999999-9999-4999-8999-999999999999';
          const { contextRef, request } = yield* issue('GUEST', { guestSessionId });
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const current = { expiresAt: now + 3_600_000, issuedAt: now - 1000, revision: 1, revoked: false };
          const recorded = (record: Option.Option<typeof current>): PurchasingContextRightsServices => ({
            ...rights(),
            guestSessions: {
              read: (input) => {
                expect(input).toEqual({ guestSessionId, storefrontAppId });
                return Effect.succeed(record);
              },
            },
          });
          const verified = yield* verify(recorded(Option.some(current)), scope(), request);
          expect(verified).toMatchObject({
            evidence: {
              subjectAuthority: {
                guestEvidenceAuthorityRef: `ccc:guest-evidence:${guestSessionId}`,
                guestSessionAuthorityRef: `ccc:guest-session:${guestSessionId}`,
                kind: 'GUEST',
                subjectAuthorityRevisionRef: '1',
              },
            },
            outcome: 'PURCHASE_CONTEXT_VERIFIED',
          });
          expect(JSON.stringify(request.subject)).not.toContain('display-only');
          for (const record of [
            Option.none(),
            Option.some({ ...current, revision: 2, revoked: true }),
            Option.some({ ...current, expiresAt: now }),
          ]) {
            expect(yield* verify(recorded(record), scope(), request)).toMatchObject({
              outcome: 'PURCHASE_CONTEXT_MISMATCH',
              reason: 'GUEST_NOT_AUTHORIZED',
            });
            expect(
              yield* storefrontPurchasingContextAuthority(recorded(record), scope()).resolve({ contextRef }),
            ).toEqual(Option.none());
          }
          const unreadable: PurchasingContextRightsServices = {
            ...rights(),
            guestSessions: {
              read: () =>
                Effect.fail(
                  new ScopedRoutineInvocationError({
                    code: 'scoped_routine_invocation_failed',
                    constraint: Option.none(),
                    ownerModuleKey: 'commerce.customer-context',
                    postgresCode: Option.none(),
                    reason: 'The Guest session record cannot be read',
                    routineKey: 'guest-session.read',
                  }),
                ),
            },
          };
          expect(yield* verify(unreadable, scope(), request)).toMatchObject({
            outcome: 'PURCHASE_CONTEXT_UNAVAILABLE',
            retryable: true,
          });
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('refuses a tampered or expired context', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* refusesTamperedAndExpired() {
          const { contextRef, request } = yield* issue('GUEST');
          for (const tampered of [
            contextRef.replace('.CZK.', '.EUR.'),
            contextRef.replace(marketId, profileId),
            contextRef.replace(':GUEST.', ':RETAIL.'),
          ]) {
            expect(tampered).not.toBe(contextRef);
            const presented = { ...request, purchasingContext: { ...request.purchasingContext, contextRef: tampered } };
            expect((yield* verify(rights(), scope(), presented)).outcome).toBe('PURCHASE_CONTEXT_MISMATCH');
          }
          expect((yield* verify(rights(), scope(), request)).outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
          yield* TestClock.adjust(Duration.minutes(5));
          expect((yield* verify(rights(), scope(), request)).outcome).toBe('PURCHASE_CONTEXT_MISMATCH');
          const fresh = yield* issue('GUEST');
          expect((yield* verify(rights(), scope(), fresh.request)).outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect(
    'keeps the owner-backed Guest reader BLOCKED while the display context answers the display price only',
    () =>
      setup.pipe(
        Effect.flatMap((services) =>
          Effect.gen(function* displayIsNotTheOwnerBackedReader() {
            const { request } = yield* issue('GUEST');
            const ownerBacked = yield* Layer.build(
              pricingPurchaseContextVerificationLive.pipe(
                Layer.provide(commerceCustomerContextProductionPricingAuthorityLive),
              ),
            ).pipe(Effect.map(Context.get(PricingPurchaseContextVerification)));
            const routed = displayContextVerificationRouter(
              makePricingPurchaseContextVerificationServices(storefrontPurchasingContextAuthority(rights(), scope())),
              ownerBacked,
            );
            expect((yield* routed.verify(request, verifiedScope)).outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
            const otherGuest = {
              ...request,
              purchasingContext: { ...request.purchasingContext, contextRef: 'ccc:owner:guest-session:1' },
            };
            expect(yield* routed.verify(otherGuest, verifiedScope)).toMatchObject({
              outcome: 'PURCHASE_CONTEXT_UNAVAILABLE',
              retryable: true,
            });
            expect(
              yield* pricingPurchaseContextProductionPreflight(otherGuest).pipe(
                Effect.provideContext(yield* Layer.build(commerceCustomerContextProductionPricingAuthorityLive)),
              ),
            ).toEqual({ displayOnlyContext: 'DISPLAY_PRICE_ONLY', ownerBackedGuestReader: 'BLOCKED' });
          }).pipe(Effect.provideContext(services)),
        ),
        withStandInDatabaseClock,
      ),
  );

  it.effect("reads a customer's rights again at every verification", () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* rereadsRights() {
          const { request } = yield* issue('RETAIL', { profileId });
          expect((yield* verify(rights(), scope(), request)).outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
          expect((yield* verify(rights('SUSPENDED'), scope(), request)).outcome).toBe('PURCHASE_CONTEXT_MISMATCH');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect(
    'never verifies a context whose Pricing support was not validated, for Pricing or anyone who prices (#2002)',
    () =>
      setup.pipe(
        Effect.flatMap((services) =>
          Effect.gen(function* refusesUnvalidatedSupport() {
            for (const audience of ['RETAIL', 'GUEST'] as const) {
              const extra = audience === 'RETAIL' ? { profileId } : {};
              const validated = yield* issue(audience, extra);
              expect((yield* verify(rights(), scope(), validated.request)).outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
              const unvalidated = yield* issue(audience, { ...extra, supportUnvalidated: '1' });
              expect((yield* verify(rights(), scope(), unvalidated.request)).outcome).not.toBe(
                'PURCHASE_CONTEXT_VERIFIED',
              );
              expect(
                yield* storefrontPurchasingContextAuthority(rights(), scope()).resolve({
                  contextRef: unvalidated.contextRef,
                }),
              ).toEqual(Option.none());
            }
          }).pipe(Effect.provideContext(services)),
        ),
        withStandInDatabaseClock,
      ),
  );

  it.effect("states a signed-in customer's Party and revisions from the Current profile record", () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* statesProfileRecord() {
          const { request } = yield* issue('RETAIL', { profileId });
          expect(yield* verify(rights(), scope(), request)).toMatchObject({
            evidence: {
              subjectAuthority: {
                partyAuthorityRef: partyId,
                partyAuthorityRevisionRef: '4',
                subjectAuthorityRef: profileId,
                subjectAuthorityRevisionRef: '4',
              },
            },
            outcome: 'PURCHASE_CONTEXT_VERIFIED',
          });
          const recorded = (read: PurchasingContextRightsServices['profiles']['readProfile']) =>
            verify({ ...rights(), profiles: { readProfile: read } }, scope(), request);
          // A profile the record no longer shows as ACTIVE is refused; one that cannot be read is unavailable.
          expect((yield* recorded(() => retailProfileRead('SUSPENDED'))).outcome).toBe('PURCHASE_CONTEXT_MISMATCH');
          expect(
            (yield* recorded(() =>
              Effect.fail(new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'down' })),
            )).outcome,
          ).toBe('PURCHASE_CONTEXT_UNAVAILABLE');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect("states a representative's subject from the profile of the named Counterparty alone", () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* statesCounterpartyRecord() {
          const counterpartyId = '88888888-8888-4888-8888-888888888888';
          const { request } = yield* issue('COUNTERPARTY', { channel: 'B2B', counterpartyId, profileId });
          const subjects = yield* Schema.decodeUnknownEffect(PortalCounterpartySubjectsResponseSchema)({
            _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE',
            counterparties: [
              {
                counterpartyRef: {
                  moduleId: 'party.registry',
                  resourceId: counterpartyId,
                  resourceType: 'party.registry.counterparty',
                  tenantId,
                },
                permissions: ['counterparty.profile.read'],
                profileRef: {
                  moduleId: 'commerce.customer-context',
                  resourceId: profileId,
                  resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
                  tenantId,
                },
                state: 'ACTIVE',
              },
            ],
          }).pipe(Effect.orDie);
          const representative = (recordedCounterpartyId: string): PurchasingContextRightsServices => ({
            ...rights(),
            counterparty: { readSubjects: () => Effect.succeed(subjects) },
            profiles: { readProfile: () => counterpartyProfileRead(recordedCounterpartyId) },
          });
          expect(yield* verify(representative(counterpartyId), scope(), request)).toMatchObject({
            evidence: { subjectAuthority: { partyAuthorityRef: counterpartyId, subjectAuthorityRevisionRef: '2' } },
            outcome: 'PURCHASE_CONTEXT_VERIFIED',
          });
          expect((yield* verify(representative(partyId), scope(), request)).outcome).toBe('PURCHASE_CONTEXT_MISMATCH');
        }).pipe(Effect.provideContext(services)),
      ),
      withStandInDatabaseClock,
    ),
  );

  it.effect('is unavailable, never verified, without a configured key', () =>
    Effect.gen(function* requiresKey() {
      const { request } = yield* issue('GUEST').pipe(Effect.provideContext(yield* Layer.build(configured)));
      const response = yield* verify(rights(), scope(), request).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
      );
      expect(response.outcome).toBe('PURCHASE_CONTEXT_UNAVAILABLE');
    }),
  );

  it.effect("answers a relayed customer about their own profile's Price Group alone", () =>
    Effect.gen(function* ownProfileOnly() {
      const profile = yield* Schema.decodeUnknownEffect(CommerceCustomerProfileTargetSchema)({
        kind: 'RETAIL',
        moduleId: 'commerce.customer-context',
        resourceId: marketId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      });
      const operationAt = yield* DateTime.now;
      const asked: string[] = [];
      const unasked = Effect.sync(() => asked.push('asked')).pipe(Effect.andThen(Effect.die('not reached')));
      const failure = yield* resolveCustomerPriceGroup(
        { authorizationSubject: { kind: 'RETAIL' }, effectiveAt: '2026-12-01T10:00:00.000Z', profile },
        tenantId,
        {
          catalog: { resolveCurrent: () => unasked },
          transaction: (body) =>
            body(
              {
                now: unasked,
                profileValidation: { inspect: () => unasked },
                relayedCustomerRights: rights(),
                store: {
                  assign: () => unasked,
                  list: () => unasked,
                  migrate: () => unasked,
                  remove: () => unasked,
                  resolve: () => unasked,
                },
              },
              { operationAt, sequence: 1 },
            ),
        },
      ).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'read_handler_not_found' });
      expect(asked).toEqual([]);
    }),
  );

  it.effect("answers a relayed representative about a company's Price Group only with its profile Permission", () =>
    Effect.gen(function* companyNeedsPermission() {
      const counterpartyRef = {
        moduleId: 'party.registry',
        resourceId: legalEntityId,
        resourceType: 'party.registry.counterparty',
        tenantId,
      };
      const profileRef = {
        moduleId: 'commerce.customer-context',
        resourceId: marketId,
        resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
        tenantId,
      };
      const profile = yield* Schema.decodeUnknownEffect(CommerceCustomerProfileTargetSchema)({
        ...profileRef,
        kind: 'COUNTERPARTY',
      });
      const subjects = yield* Schema.decodeUnknownEffect(PortalCounterpartySubjectsResponseSchema)({
        _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE',
        counterparties: [{ counterpartyRef, permissions: ['counterparty.history.read_own'], profileRef }],
      });
      const asked: string[] = [];
      const unasked = Effect.sync(() => asked.push('asked')).pipe(Effect.andThen(Effect.die('not reached')));
      const operationAt = yield* DateTime.now;
      const input = yield* Schema.decodeUnknownEffect(CustomerPriceGroupResolutionRequestSchema)({
        authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
        effectiveAt: '2026-12-01T10:00:00.000Z',
        profile,
      });
      const failure = yield* resolveCustomerPriceGroup(input, tenantId, {
        catalog: { resolveCurrent: () => unasked },
        transaction: (body) =>
          body(
            {
              now: unasked,
              profileValidation: { inspect: () => unasked },
              relayedCustomerRights: { ...rights(), counterparty: { readSubjects: () => Effect.succeed(subjects) } },
              store: {
                assign: () => unasked,
                list: () => unasked,
                migrate: () => unasked,
                remove: () => unasked,
                resolve: () => unasked,
              },
            },
            { operationAt, sequence: 1 },
          ),
      }).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'read_handler_not_found' });
      expect(asked).toEqual([]);
    }),
  );

  it.effect('never treats a Market reference as a purchasing context', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* marketReferenceIsNoContext() {
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const contextRef = yield* sealPurchasingContextReference(
            yield* purchasingContextKey,
            binding,
            factsAt(now, 'MARKET'),
          );
          const resolved = yield* storefrontPurchasingContextAuthority(rights(), scope()).resolve({ contextRef });
          expect(resolved).toEqual(Option.none());
        }).pipe(Effect.provideContext(services)),
      ),
    ),
  );
});

const retailRestrictions = (overrides: Readonly<Record<string, Schema.Json>> = {}) => {
  const sellerRef = {
    moduleId: 'core.identity',
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  };
  return Schema.decodeUnknownSync(MarketSubjectRestrictionsCurrentResponseSchema)({
    channelConstraint: { allowedChannels: ['B2C'], kind: 'ALLOWED_CHANNELS' },
    completenessEvidence: {
      observedAt: '2026-12-01T00:00:00.000Z',
      ownerRevision: 'revision-1',
      scope: { kind: 'EXACT_PREDICATE', predicateRef: 'retail-profile' },
    },
    decision: 'ALLOWED',
    evidenceRefs: ['profile'],
    marketConstraint: { kind: 'ANY_MARKET' },
    observedAt: '2026-12-01T00:00:00.000Z',
    outcome: 'SUBJECT_RESTRICTIONS_CURRENT',
    ownerRevision: 'revision-1',
    profileState: 'ACTIVE',
    sellerConstraint: { kind: 'FIXED_SELLER', sellerRef },
    subject: {
      kind: 'RETAIL_PROFILE',
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: profileId,
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
    },
    ...overrides,
  });
};

const onlyMarket = (resourceId: string): Schema.Json => ({
  kind: 'ALLOWED_MARKETS',
  marketRefs: [
    { moduleId: 'commerce.market-catalog', resourceId, resourceType: 'commerce.market-catalog.market', tenantId },
  ],
});

const currencyCompleteness = {
  observedAt: '2026-12-01T00:00:00.000Z',
  ownerRevision: 'PURCHASE_CURRENCY:1',
  scope: { kind: 'EXACT_PREDICATE', predicateRef: 'commerce.customer-context.policy.purchase_currency.current' },
} as const;
const policyOf = (allowedCurrencies: readonly string[], defaultCurrency: string): CurrencyPolicyDecision => ({
  allowedCurrencies: [...allowedCurrencies],
  completeness: currencyCompleteness,
  defaultCurrency,
  policyRevisionIds: ['policy-1'],
});
const policyFor = (subject: PurchaseCurrencySubject) =>
  subject.kind === 'GUEST' ? policyOf(['CZK', 'EUR'], 'CZK') : policyOf(['CZK', 'EUR'], 'EUR');

it.effect('keeps each Market’s configured default through Guest issuance and refuses an unsupported default', () =>
  setup.pipe(
    Effect.flatMap((services) =>
      Effect.gen(function* marketCurrencies() {
        const markets = [
          { currencyCode: 'CHF', id: marketId },
          { currencyCode: 'GBP', id: '77777777-7777-4777-8777-777777777777' },
        ];
        const supportedCurrencies = markets.map(({ currencyCode }) => currencyCode);
        const seller = { sellingLegalEntityId: legalEntityId };
        const current = yield* Schema.decodeUnknownEffect(CurrentPurchaseCurrencyPolicySetSchema)({
          candidates: markets.flatMap(({ currencyCode, id }, index) => {
            const period = { effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null };
            return [
              {
                ...period,
                policyRevisionId: `10000000-0000-4000-8000-00000000001${index}`,
                scope: { ...seller, kind: 'SELLER' },
                value: { currencyCode, kind: 'ALLOWED_CURRENCY_CONSTRAINT' },
              },
              {
                ...period,
                policyRevisionId: `10000000-0000-4000-8000-00000000002${index}`,
                scope: { ...seller, channelId: 'B2C', commerceMarketId: id, kind: 'MARKET_CHANNEL_SELLER' },
                value: { currencyCode, kind: 'DEFAULT_CURRENCY' },
              },
            ];
          }),
          completeness: currencyCompleteness,
        });
        for (const { currencyCode, id } of markets) {
          const policy = yield* composeCurrentPurchaseCurrencyPolicy(
            current,
            { ...seller, channelId: 'B2C', marketId: id, storefrontId: storefrontAppId, tenantId },
            current.completeness.observedAt,
          );
          const selected = yield* Schema.decodeUnknownEffect(PurchaseCurrencySelectedSchema)(
            selectPurchaseCurrency({ policy, pricing: { supportedCurrencies } }),
          );
          expect(selected).toMatchObject({ currencyCode, source: 'POLICY_DEFAULT' });
          const { contextRef, key, request } = yield* issue('GUEST', {
            currencyCode: selected.currencyCode,
            marketId: id,
            supportedCurrencies: supportedCurrencies.join(','),
          });
          expect((yield* verify(rights(), scope(), request)).outcome).toBe('PURCHASE_CONTEXT_VERIFIED');
          const source = Option.getOrThrow(yield* openPurchasingContextReference(key, binding, contextRef));
          expect(source).toMatchObject({ currencyCode, marketId: id });
          expect(reselectDisplayCurrency({ policy, source })).toMatchObject({ currencyCode, source: 'POLICY_DEFAULT' });
          expect(
            Schema.is(NoUsablePurchaseCurrency)(
              selectPurchaseCurrency({
                policy,
                pricing: { supportedCurrencies: supportedCurrencies.filter((code) => code !== currencyCode) },
              }),
            ),
          ).toBe(true);
        }
      }).pipe(Effect.provideContext(services)),
    ),
    withStandInDatabaseClock,
  ),
);

describe('Purchase Currency of a signed-in customer’s display context (#1419 CTX-05)', () => {
  const counterparty = purchasingContextSubject(
    factsAt(0, 'COUNTERPARTY', { counterpartyId: legalEntityId, profileId }),
    tenantId,
  );
  const source = { currencyCode: 'CZK', supportedCurrencies: 'CZK,EUR' } as const;

  it('decides again for the Counterparty, whose currency differs from the storefront default', () => {
    expect(reselectDisplayCurrency({ policy: policyFor(NO_SUBJECT_YET_CURRENCY_SUBJECT), source })).toMatchObject({
      currencyCode: 'CZK',
    });
    expect(reselectDisplayCurrency({ policy: policyFor(counterparty), source })).toMatchObject({
      currencyCode: 'EUR',
      source: 'POLICY_DEFAULT',
    });
  });

  it('keeps a visitor’s explicit choice only while the subject’s policy and Pricing still allow it', () => {
    const explicit = { ...source, explicitCurrency: '1' } as const;
    const policy = policyOf(['CZK', 'EUR'], 'EUR');
    expect(reselectDisplayCurrency({ policy, source: explicit })).toMatchObject({
      currencyCode: 'CZK',
      source: 'EXPLICIT_CHOICE',
    });
    expect(reselectDisplayCurrency({ policy: policyOf(['EUR'], 'EUR'), source: explicit })).toMatchObject({
      reason: 'POLICY_UNSUPPORTED',
    });
    expect(reselectDisplayCurrency({ policy, source: { ...explicit, supportedCurrencies: 'EUR' } })).toMatchObject({
      reason: 'PRICING_UNSUPPORTED',
    });
  });

  it.effect('seals how the currency was decided and what Pricing supported without a longer reference to Pricing', () =>
    setup.pipe(
      Effect.flatMap((services) =>
        Effect.gen(function* sealsCurrencyFacts() {
          const now = DateTime.toEpochMillis(yield* DateTime.now);
          const key = yield* purchasingContextKey;
          const facts = factsAt(now, 'GUEST', {
            explicitCurrency: '1',
            supportedCurrencies: 'AAA,BBB,CCC,DDD,EEE,FFF,GGG,HHH',
          });
          const contextRef = yield* sealPurchasingContextReference(key, binding, facts);
          expect(yield* openPurchasingContextReference(key, binding, contextRef)).toEqual(Option.some(facts));
          // A Retail customer's reference, the longest Pricing is composed to accept, is 237 characters.
          expect(contextRef.length).toBeLessThanOrEqual(237);
        }).pipe(Effect.provideContext(services)),
      ),
    ),
  );
});

describe('Market admission of a signed-in customer’s display context', () => {
  const asked = { channel: 'B2C', legalEntityId, marketId } as const;
  it('admits only what the profile’s Current restrictions positively allow', () => {
    expect(restrictionsAdmitMarket(retailRestrictions(), asked)).toBe(true);
    expect(restrictionsAdmitMarket(retailRestrictions({ marketConstraint: onlyMarket(marketId) }), asked)).toBe(true);
    expect(restrictionsAdmitMarket(retailRestrictions({ marketConstraint: onlyMarket(profileId) }), asked)).toBe(false);
    expect(restrictionsAdmitMarket(retailRestrictions({ decision: 'DENIED' }), asked)).toBe(false);
    expect(restrictionsAdmitMarket(retailRestrictions(), { ...asked, channel: 'B2B' })).toBe(false);
    expect(restrictionsAdmitMarket(retailRestrictions(), { ...asked, legalEntityId: profileId })).toBe(false);
    expect(
      restrictionsAdmitMarket(
        { outcome: 'SUBJECT_RESTRICTIONS_UNAVAILABLE', reason: 'unreadable', retryable: true },
        asked,
      ),
    ).toBe(false);
  });
});

it('publishes storefront-purchasing-context as a typed Core SDK operation on the route it serves', () => {
  expect(storefrontPurchasingContextOperation).toMatchObject({
    kind: 'read',
    provider: {
      entrypointKey: 'commerce.customer-context.api.storefront-purchasing-context',
      moduleId: 'commerce.customer-context',
      schemaVersion: '1',
    },
    route: { path: '/reads/storefront-purchasing-context' },
  });
});

it('publishes customer-purchasing-context as a typed Core SDK operation on the route it serves', () => {
  expect(customerPurchasingContextOperation).toMatchObject({
    kind: 'read',
    provider: {
      entrypointKey: 'commerce.customer-context.api.customer-purchasing-context',
      moduleId: 'commerce.customer-context',
      schemaVersion: '1',
    },
    route: { path: '/reads/customer-purchasing-context' },
  });
});
