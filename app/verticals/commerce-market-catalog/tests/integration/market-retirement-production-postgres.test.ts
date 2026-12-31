import { executeAssociateStorefrontWithAuthorization } from '../../src/api/associate-storefront-action-client.ts';
import { executeRemoveStorefrontAssociationWithAuthorization } from '../../src/api/remove-storefront-association-action-client.ts';
import { DateTime, Effect, Option, Predicate, Redacted } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { executeCreateMarketWithAuthorization } from '../../src/api/create-market-action-client.ts';
import { executeCurrentMarketCatalogWithAuthorization } from '../../src/api/current-market-catalog-client.ts';
import { executeRetireMarketWithAuthorization } from '../../src/api/retire-market-action-client.ts';
import { makeMarketRevisionNativeFixture, marketRevisionNativeServices } from '../fixtures/market-revision-native.ts';

const actionProposalAcceptedTag = 'ActionProposalAccepted';
const committedActionRequired = 'Expected a committed Action result, not a proposal receipt';

// Genuine issuer, registered owner clients and real Core/Market/CCC persistence replace the old
// scripted gateway and direct-runtime fixture, which bypassed required retirement preparation.
it.layer(marketRevisionNativeServices, { excludeTestServices: true })((suite) =>
  suite.effect('retires and removes the association when deployed Cart and Order lack tenant installs', () =>
    Effect.gen(function* verifyPublishedReservationSettlement() {
      const owner = yield* makeMarketRevisionNativeFixture();
      expect(owner.snapshot.composition.modules.map(({ moduleId }) => moduleId)).toEqual(
        expect.arrayContaining(['commerce.cart', 'commerce.order']),
      );
      expect(owner.relaySourcePrincipalId).not.toBe(owner.principal.principalId);
      const admit = Effect.fn('MarketRetirementAudit.admit')(function* admit(requestCorrelation: string) {
        const admitted = yield* owner.issue({
          audience: 'commerce-market-catalog',
          compositionRevision: owner.compositionRevision,
          legalEntityId: owner.legalEntityId,
          requestCorrelation,
        });
        return {
          authorization: Redacted.value(admitted.credential),
          options: {
            baseUrl: admitted.baseUrl,
            compositionRevision: owner.compositionRevision,
            idempotencyKey: requestCorrelation,
          },
          requestCorrelation,
        };
      });
      const creation = yield* admit('reservation-audit-create');
      const created = yield* executeCreateMarketWithAuthorization(
        {
          channels: ['B2C'],
          effectivePeriod: { startsAt: DateTime.subtract(owner.now, { hours: 1 }) },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: 'RESERVATION_AUDIT',
          marketId: owner.marketRef.resourceId,
          purpose: 'Verify real original-actor reservation settlement',
          reason: 'Create the Market through its public Action',
          sellingLegalEntityRef: owner.sellerRef,
          supportedLocales: ['cs-CZ'],
        },
        creation.authorization,
        creation.requestCorrelation,
        creation.options,
      );
      assert(!Predicate.isTagged(created, actionProposalAcceptedTag), committedActionRequired);
      const associationPayload = {
        associationId: owner.associationRef.resourceId,
        channel: 'B2C',
        effectivePeriod: { startsAt: owner.now },
        expectedMarketDefinitionRevisionRef: created.definitionRevisionRef,
        marketRef: owner.marketRef,
        provenance: { kind: 'CONFIGURATION_ACTION', reference: 'native-http' },
        reason: 'Use actual registered Storefront evidence',
        sellingLegalEntityRef: owner.sellerRef,
        storefrontRef: owner.storefrontRef,
      } as const;
      const association = yield* admit('reservation-audit-associate');
      const associated = yield* executeAssociateStorefrontWithAuthorization(
        associationPayload,
        association.authorization,
        association.requestCorrelation,
        association.options,
      );
      assert(!Predicate.isTagged(associated, actionProposalAcceptedTag), committedActionRequired);
      const effectiveAt = DateTime.makeUnsafe(DateTime.toEpochMillis(owner.now) + 1);
      const retirement = yield* admit('reservation-audit-retire');
      const retired = yield* executeRetireMarketWithAuthorization(
        {
          effectiveAt,
          expectedCurrentDefinitionRevisionRef: created.definitionRevisionRef,
          expectedRevision: created.revision,
          marketRef: owner.marketRef,
          reason: 'Require actual CCC reservation and committed settlement',
        },
        retirement.authorization,
        retirement.requestCorrelation,
        retirement.options,
      );
      assert(!Predicate.isTagged(retired, actionProposalAcceptedTag), committedActionRequired);
      expect(retired).toMatchObject({ changed: true, lifecycle: 'RETIRED', marketRef: owner.marketRef });
      const removal = yield* admit('native-remove-association');
      const removed = yield* executeRemoveStorefrontAssociationWithAuthorization(
        {
          associationRef: associated.associationRef,
          effectiveAt: DateTime.makeUnsafe(DateTime.toEpochMillis(effectiveAt) + 1),
          expectedRevision: associated.revision,
          marketRef: owner.marketRef,
          reason: 'End the owned association',
          storefrontRef: owner.storefrontRef,
        },
        removal.authorization,
        removal.requestCorrelation,
        removal.options,
      );
      assert(!Predicate.isTagged(removed, actionProposalAcceptedTag), committedActionRequired);
      expect(removed).toMatchObject({ changed: true, revision: associated.revision + 1 });
      const readback = yield* admit('reservation-audit-current');
      const current = yield* executeCurrentMarketCatalogWithAuthorization(
        { at: DateTime.makeUnsafe(DateTime.toEpochMillis(effectiveAt) + 1) },
        readback.authorization,
        readback.requestCorrelation,
        readback.options,
      );
      expect(
        current.markets.find((market) => market.marketRef.resourceId === owner.marketRef.resourceId),
      ).toMatchObject({
        lifecycle: 'RETIRED',
        marketRef: owner.marketRef,
      });
      const evidence = yield* owner.evidence();
      expect(evidence.admissions).toEqual([{ status: 'COMMITTED' }]);
      const invocations = evidence.invocations.filter(
        (invocation) =>
          invocation.actionKey === 'commerce.customer-context.reserve-market-retirement' &&
          invocation.status === 'succeeded',
      );
      expect(invocations).toHaveLength(2);
      expect(new Set(invocations.map((invocation) => invocation.actionInvocationId)).size).toBe(2);
      const settlements = [];
      for (const invocation of invocations) {
        expect(invocation.principalId).toEqual(Option.some(owner.principal.principalId));
        const joined = evidence.audits.filter(
          (audit) =>
            Option.contains(audit.actionInvocationId, invocation.actionInvocationId) &&
            audit.outcome === 'succeeded' &&
            audit.outcomeStage === 'execution' &&
            audit.outcomeCode === 'action_executed',
        );
        expect(joined).toHaveLength(1);
        const [audit] = joined;
        assert(audit !== undefined);
        expect(audit.principalId).toEqual(Option.some(owner.principal.principalId));
        assert(Option.isSome(audit.retirementReservation));
        settlements.push(audit.retirementReservation.value);
      }
      expect(settlements).toEqual(
        expect.arrayContaining([
          { lifecycle: 'RESERVED', reservationVersion: 1 },
          { lifecycle: 'COMMITTED', reservationVersion: 2 },
        ]),
      );
    }).pipe(Effect.scoped),
  ),
);

it.layer(marketRevisionNativeServices, { excludeTestServices: true })((suite) =>
  suite.effect('schedules a retirement effective tomorrow: Customer Context assesses it as of now', () =>
    Effect.gen(function* verifyScheduledRetirement() {
      const owner = yield* makeMarketRevisionNativeFixture();
      const admit = Effect.fn('MarketRetirementSchedule.admit')(function* admit(requestCorrelation: string) {
        const admitted = yield* owner.issue({
          audience: 'commerce-market-catalog',
          compositionRevision: owner.compositionRevision,
          legalEntityId: owner.legalEntityId,
          requestCorrelation,
        });
        return {
          authorization: Redacted.value(admitted.credential),
          options: {
            baseUrl: admitted.baseUrl,
            compositionRevision: owner.compositionRevision,
            idempotencyKey: requestCorrelation,
          },
          requestCorrelation,
        };
      });
      const creation = yield* admit('scheduled-retirement-create');
      const created = yield* executeCreateMarketWithAuthorization(
        {
          channels: ['B2C'],
          effectivePeriod: { startsAt: DateTime.subtract(owner.now, { hours: 1 }) },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: 'SCHEDULED_RETIREMENT',
          marketId: owner.marketRef.resourceId,
          purpose: 'Verify a retirement scheduled for a future instant',
          reason: 'Create the Market through its public Action',
          sellingLegalEntityRef: owner.sellerRef,
          supportedLocales: ['cs-CZ'],
        },
        creation.authorization,
        creation.requestCorrelation,
        creation.options,
      );
      assert(!Predicate.isTagged(created, actionProposalAcceptedTag), committedActionRequired);
      const effectiveAt = DateTime.add(yield* DateTime.now, { days: 1 });
      const retirement = yield* admit('scheduled-retirement-retire');
      const retired = yield* executeRetireMarketWithAuthorization(
        {
          effectiveAt,
          expectedCurrentDefinitionRevisionRef: created.definitionRevisionRef,
          expectedRevision: created.revision,
          marketRef: owner.marketRef,
          reason: 'Retire the Market tomorrow',
        },
        retirement.authorization,
        retirement.requestCorrelation,
        retirement.options,
      );
      assert(!Predicate.isTagged(retired, actionProposalAcceptedTag), committedActionRequired);
      expect(retired).toMatchObject({ changed: true, lifecycle: 'RETIRED', marketRef: owner.marketRef });
      const lifecycleAt = Effect.fn('MarketRetirementSchedule.lifecycleAt')(function* lifecycleAt(
        at: DateTime.Utc,
        requestCorrelation: string,
      ) {
        const readback = yield* admit(requestCorrelation);
        const current = yield* executeCurrentMarketCatalogWithAuthorization(
          { at },
          readback.authorization,
          readback.requestCorrelation,
          readback.options,
        );
        return current.markets.find((market) => market.marketRef.resourceId === owner.marketRef.resourceId)?.lifecycle;
      });
      expect(yield* lifecycleAt(yield* DateTime.now, 'scheduled-retirement-today')).toBe('ACTIVE');
      expect(yield* lifecycleAt(DateTime.add(effectiveAt, { milliseconds: 1 }), 'scheduled-retirement-after')).toBe(
        'RETIRED',
      );
      const evidence = yield* owner.evidence();
      expect(evidence.admissions).toEqual([{ status: 'COMMITTED' }]);
    }).pipe(Effect.scoped),
  ),
);

it.layer(marketRevisionNativeServices, { excludeTestServices: true })((suite) =>
  suite.effect('refuses retirement while a seller default uses the Market without publishing retirement', () =>
    Effect.gen(function* refuseLiveMarket() {
      const owner = yield* makeMarketRevisionNativeFixture();
      const created = yield* owner.createR1();
      yield* owner.setSellerDefault();
      const before = yield* owner.evidence();
      const requestCorrelation = 'retirement-live-default';
      const admitted = yield* owner.issue({
        audience: 'commerce-market-catalog',
        compositionRevision: owner.compositionRevision,
        legalEntityId: owner.legalEntityId,
        requestCorrelation,
      });
      const refused = yield* executeRetireMarketWithAuthorization(
        {
          effectiveAt: owner.now,
          expectedCurrentDefinitionRevisionRef: created.definitionRevisionRef,
          expectedRevision: created.revision,
          marketRef: owner.marketRef,
          reason: 'Must not retire a seller default',
        },
        Redacted.value(admitted.credential),
        requestCorrelation,
        {
          baseUrl: admitted.baseUrl,
          compositionRevision: owner.compositionRevision,
          idempotencyKey: requestCorrelation,
        },
      ).pipe(Effect.result);
      expect(refused).toMatchObject({
        failure: {
          code: 'market_retirement_impact_assessment_rejected',
          detail: 'Market retirement is blocked by current Market references',
          status: 422,
        },
      });
      const after = yield* owner.evidence();
      expect(after.outboxCount).toBe(before.outboxCount);
      expect(after.admissions).not.toContainEqual({ status: 'COMMITTED' });
    }).pipe(Effect.scoped),
  ),
);

it.layer(marketRevisionNativeServices, { excludeTestServices: true })((suite) =>
  suite.effect('never clears an unavailable Cart, including after suspension', () =>
    Effect.gen(function* retainedCart() {
      const owner = yield* makeMarketRevisionNativeFixture();
      const created = yield* owner.createR1();
      const before = yield* owner.evidence();
      for (const state of ['active', 'suspended'] as const) {
        yield* owner.setCartState(state);
        const requestCorrelation = `retirement-cart-${state}`;
        const admitted = yield* owner.issue({
          audience: 'commerce-market-catalog',
          compositionRevision: owner.compositionRevision,
          legalEntityId: owner.legalEntityId,
          requestCorrelation,
        });
        const refused = yield* executeRetireMarketWithAuthorization(
          {
            effectiveAt: owner.now,
            expectedCurrentDefinitionRevisionRef: created.definitionRevisionRef,
            expectedRevision: created.revision,
            marketRef: owner.marketRef,
            reason: 'Cart obligations remain unknown',
          },
          Redacted.value(admitted.credential),
          requestCorrelation,
          {
            baseUrl: admitted.baseUrl,
            compositionRevision: owner.compositionRevision,
            idempotencyKey: requestCorrelation,
          },
        ).pipe(Effect.result);
        expect(refused).toMatchObject({
          failure: { code: 'market_retirement_impact_assessment_unavailable', status: 503 },
        });
        const after = yield* owner.evidence();
        expect(after.admissions).toEqual([]);
        expect(after.outboxCount).toBe(before.outboxCount);
      }
    }).pipe(Effect.scoped),
  ),
);
