import {
  AvailabilityConsumerResponseSchema,
  availabilityMaterialOwners,
} from '@app/availability-contracts/current-availability-values';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import { StorefrontProductVariantAvailabilityResponseSchema } from '@app/commerce-storefront-api-contracts/products';
import { StorefrontPurchasingContextViewSchema } from '@app/commerce-customer-context-contracts/purchasing-context';
import { Clock, DateTime, Effect, Option, Redacted, Schema, Struct } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { readProductAvailability } from '../../api/ingress/product-availability.ts';
import { projectProductAvailability, projectProductAvailabilityAnswer } from '../../api/ingress/product-projection.ts';

const tenantId = '2a7b7c74-be2a-4c75-9a5b-5b8b2b5bee33';
const productId = '0b6f5a52-9d0e-4a53-9b7e-3f6f0f3c9a11';
const variantId = '3e9c8d85-ca3b-4d86-8eab-6c9c3c6fcd44';
const unitId = '4fad9e96-db4c-4e97-9fbc-7dad4d7fde55';
const legalEntityId = '7b8c9d0e-1f2a-4b3c-8d4e-5f6a7b8c9d0e';
const marketId = '6a9b9f1e-8e3d-4f3c-8d2e-0c1d2e3f4a5b';
const question = { marketId, productId, quantity: '2', unitId, variantId };
const instant = '2026-12-01T08:00:00.000Z';
const issuedAt = '2026-12-01T07:59:59.000Z';
const expiresAt = '2026-12-01T08:00:02.000Z';
const verificationRef = 'ccc:display-only:verification:nonce';
const catalogRef = <Kind extends string>(resourceType: Kind, resourceId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: `commerce.catalog.${resourceType}`,
    tenantId,
  }) as const;

const answerOf = (outcome: string, currentness: string, amount = '2', authority = 'INFORMATIONAL_ONLY') =>
  Schema.decodeUnknownSync(AvailabilityConsumerResponseSchema)({
    bundleDisposition: 'NOT_REPRESENTED',
    currentDecision: {
      authority,
      currentness,
      deliveryBoundary: {
        carrierAndMethod: 'NOT_ASSESSED',
        exactDestination: 'NOT_ASSESSED',
        fulfillmentExecution: 'NOT_ASSESSED',
        physicalDeliveryPrerequisite: 'NOT_REQUIRED',
        promiseScope: 'GENERAL_PROSPECTIVE_PURCHASE',
      },
      evaluatedAt: instant,
      materialEvidence: availabilityMaterialOwners.map((owner) => ({
        businessAt: instant,
        contractRef: `${owner}:contract`,
        evidenceRef: owner === 'COMMERCE_PURCHASING_CONTEXT' ? verificationRef : `${owner}:evidence`,
        invalidationConditions: ['SOURCE_CHANGED'],
        observedAt: instant,
        owner,
        sourceRevisionRefs: owner === 'COMMERCE_PURCHASING_CONTEXT' ? ['1', '7'] : [`${owner}:1`],
        validFrom: owner === 'COMMERCE_PURCHASING_CONTEXT' ? issuedAt : instant,
        validUntil: expiresAt,
      })),
      outcome,
      purchasingContext: {
        contextRef: 'context',
        contextRevision: '1',
        scope: { channelId: 'B2C', legalEntityId, marketId, tenantId },
        verificationRef,
      },
      quantity: { amount, unitRef: catalogRef('product-unit', unitId) },
      reasons: [],
      reservationProof: 'NOT_PROVIDED',
      selection: { productRef: catalogRef('product', productId), variantRef: catalogRef('variant', variantId) },
      useBoundary: { kind: 'INFORMATIONAL', requiredAt: instant },
    },
  });

const projected = (outcome: string, currentness = 'OWNER_VERIFIED_CURRENT') =>
  projectProductAvailability(question, Option.some(answerOf(outcome, currentness)));
const availabilityOwner = 'commerce.availability.api.current-availability';
const served = (availability: ReturnType<typeof projected>) =>
  Schema.decodeUnknownSync(StorefrontProductVariantAvailabilityResponseSchema)(
    projectProductAvailabilityAnswer(productId, availability),
  );

describe('Product availability projection', () => {
  it('states a Current positive decision with its own authority and no notice', () => {
    expect(served(projected('AVAILABLE'))).toMatchObject({
      availability: { authority: 'INFORMATIONAL_ONLY', outcome: 'AVAILABLE', reservationProof: 'NOT_PROVIDED' },
      notices: [],
      productId,
      provenance: {
        availability: availabilityOwner,
        visibility: 'commerce.assortment.api.storefront-product-visibility',
      },
      visibilityContext: 'PUBLIC',
    });
  });

  it('answers a pack only from a decision about that pack, never from one about its Variant', () => {
    const packageDefinitionId = '5c2a1d0e-7f64-4a0b-8d3c-2b9f1e6a7c45';
    const pack = { ...question, packageOption: { packageDefinitionId, revision: 2, revisionId: packageDefinitionId } };
    expect(
      projectProductAvailability(pack, Option.some(answerOf('AVAILABLE', 'OWNER_VERIFIED_CURRENT'))),
    ).toMatchObject({ outcome: 'INDETERMINATE', packageOptionId: packageDefinitionId });
  });

  it('never states an informational negative as unavailable: a negative needs proof for the exact use', () => {
    for (const authority of ['INFORMATIONAL_ONLY', 'HISTORICAL_ONLY', 'UNPROVEN']) {
      const availability = projectProductAvailability(
        question,
        Option.some(answerOf('UNAVAILABLE', 'OWNER_VERIFIED_CURRENT', '2', authority)),
      );
      expect(served(availability)).toMatchObject({
        availability: { outcome: 'INDETERMINATE', quantity: '2' },
        notices: [storefrontNotice('AVAILABILITY_INDETERMINATE')],
      });
      expect(served(availability).provenance).not.toHaveProperty('availability');
    }
  });

  it('states a Current informational negative only in its own optional field, beside the unchanged outcome', () => {
    expect(served(projected('UNAVAILABLE')).availability).toMatchObject({
      informationalOutcome: 'UNAVAILABLE',
      outcome: 'INDETERMINATE',
    });
    for (const availability of [
      projected('AVAILABLE'),
      projected('INDETERMINATE'),
      projected('UNAVAILABLE', 'INDETERMINATE'),
      projectProductAvailability(question, Option.none()),
      projectProductAvailability(
        question,
        Option.some(answerOf('UNAVAILABLE', 'OWNER_VERIFIED_CURRENT', '2', 'HISTORICAL_ONLY')),
      ),
    ]) {
      expect(served(availability).availability).not.toHaveProperty('informationalOutcome');
    }
  });

  it('states an exact-use negative as unavailable', () => {
    const availability = projectProductAvailability(
      question,
      Option.some(answerOf('UNAVAILABLE', 'OWNER_VERIFIED_CURRENT', '2', 'CURRENT_EXACT_USE')),
    );
    expect(served(availability)).toMatchObject({
      availability: { outcome: 'UNAVAILABLE' },
      notices: [storefrontNotice('PRODUCT_NOT_AVAILABLE')],
      provenance: { availability: availabilityOwner },
    });
  });

  it('never turns an unverified or unanswered question into a negative', () => {
    const uncertain = [
      projected('INDETERMINATE'),
      projected('UNAVAILABLE', 'INDETERMINATE'),
      projected('AVAILABLE', 'INDETERMINATE'),
      projectProductAvailability(question, Option.none()),
      // A decision about another quantity answers a different question.
      projectProductAvailability(question, Option.some(answerOf('UNAVAILABLE', 'OWNER_VERIFIED_CURRENT', '5'))),
    ];
    for (const availability of uncertain) {
      expect(served(availability)).toMatchObject({
        availability: { outcome: 'INDETERMINATE', quantity: '2' },
        notices: [storefrontNotice('AVAILABILITY_INDETERMINATE')],
      });
      // No owner supplied a value, so none is named.
      expect(served(availability).provenance).not.toHaveProperty('availability');
    }
  });
});

const now = DateTime.toEpochMillis(DateTime.makeUnsafe(instant));
const sessionId = '28c654c4-597c-4746-a47e-88adf0cc1254';
const guest = {
  guestEvidenceRef: `ccc:guest-evidence:${sessionId}`,
  guestSessionRef: `ccc:guest-session:${sessionId}`,
  kind: 'GUEST',
};
const issuedView = (actor: typeof guest) =>
  Schema.decodeUnknownSync(StorefrontPurchasingContextViewSchema)({
    channelId: 'B2C',
    currencyCode: 'CZK',
    marketContextRef: 'context',
    marketId,
    operationTime: issuedAt,
    outcome: 'ISSUED',
    purchasingContext: {
      accessDecision: {
        decisionRef: 'ccc:display-only:access:anonymous-not-owner-verified',
        decisionRevision: 'nonce',
      },
      actor,
      commercialSettingsDecision: {
        decisionRef: 'ccc:display-only:commercial-settings:not-an-owner-decision',
        decisionRevision: 'nonce',
      },
      contextRef: 'context',
      contextRevision: '1',
      currencyResolution: {
        currencyCode: 'CZK',
        resolutionRef: 'ccc:display-only:currency:decided-when-issued',
        resolutionRevision: '1',
      },
      subject: actor,
    },
    sellingLegalEntityId: legalEntityId,
    validUntil: expiresAt,
  });
const view = issuedView(guest);
const anonymousView = issuedView({
  guestEvidenceRef: 'ccc:display-only:no-owner-evidence:nonce',
  guestSessionRef: 'ccc:display-only:no-guest-session:nonce',
  kind: 'GUEST',
});
const positive = answerOf('AVAILABLE', 'OWNER_VERIFIED_CURRENT');
const scope = { channelId: 'B2C', legalEntityId, marketId, tenantId };
const dimensions = { ownerRef: 'context', ownerRevisionRef: '1', storefrontRef: 'shop' };
const purchasingContext = { ...positive.currentDecision.purchasingContext, dimensions, scope };
const decision = { ...positive.currentDecision, purchasingContext };

// Move wall time as the response arrives, independently of the timeout scheduler.
type DecisionChanges = Partial<(typeof AvailabilityConsumerResponseSchema.Encoded)['currentDecision']>;
const read = (
  changes: DecisionChanges,
  elapsed = 1,
  budget = 3000,
  context = view,
  selectedMarket: string = marketId,
  anonymous = false,
) =>
  Effect.gen(function* readAnswer() {
    const clock = yield* Clock.Clock;
    let time = now;
    const requests: Request[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      requests.push(new Request(input, init));
      time += elapsed;
      return Response.json({ ...positive, currentDecision: { ...decision, ...changes } });
    };
    const channel: StorefrontChannelRequestContext = {
      channel: 'B2C',
      correlationId: 'correlation',
      delegate: () =>
        Effect.succeed({
          apiBaseUrl: new URL('https://availability.invalid'),
          authorization: Redacted.make('credential'),
          compositionRevision: 'revision',
        }),
      refuse: () => Effect.die('unexpected refusal'),
      sellingLegalEntityId: legalEntityId,
      startedAtMillis: now - 1100,
      storefrontAppId: 'shop',
      tenantId,
    };
    const answer = yield* readProductAvailability(
      anonymous ? channel : { ...channel, guestSessionRef: guest.guestSessionRef },
      Effect.succeed(context),
      { ...question, marketId: selectedMarket },
      now + budget,
    ).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(Clock.Clock, {
        currentTimeMillis: Effect.sync(() => time),
        currentTimeMillisUnsafe: () => time,
        currentTimeNanos: clock.currentTimeNanos,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        sleep: (duration) => clock.sleep(duration),
      }),
    );
    const response = served(projectProductAvailability(question, answer));
    if (context !== (anonymous ? anonymousView : view) || selectedMarket !== marketId) {
      expect(requests).toHaveLength(0);
      return { answer, response };
    }
    expect(requests).toHaveLength(1);
    const [request] = requests;
    if (request === undefined) {
      return yield* Effect.die('Missing Availability request');
    }
    expect(yield* Effect.promise(() => request.json())).toMatchObject({
      contextResolutionRef: 'context',
      quantity: decision.quantity,
      representedInBundle: false,
      requestedUse: 'INFORMATIONAL',
      selection: decision.selection,
    });
    return { answer, response };
  });

describe('Guest Product Availability owner read', () => {
  it.effect('credits a current answer resolved after Guest context issuance', () =>
    Effect.gen(function* exact() {
      expect((yield* read({})).response).toMatchObject({
        availability: { outcome: 'AVAILABLE' },
        provenance: { availability: availabilityOwner },
      });
    }),
  );
  it.effect('accepts inventory observed between evaluation and receipt', () =>
    Effect.gen(function* inventory() {
      const observedAt = '2026-12-01T08:00:00.001Z';
      const materialEvidence = decision.materialEvidence.map((entry) =>
        entry.owner === 'INVENTORY' ? { ...entry, businessAt: observedAt, observedAt } : { ...entry, observedAt },
      );
      expect(Option.isSome((yield* read({ materialEvidence }, 2)).answer)).toBe(true);
    }),
  );
  it.effect('binds anonymous reads to the display-only Guest', () =>
    Effect.gen(function* anonymous() {
      expect(Option.isSome((yield* read({}, 1, 3000, anonymousView, marketId, true)).answer)).toBe(true);
      expect(Option.isNone((yield* read({}, 1, 3000, view, marketId, true)).answer)).toBe(true);
      expect(Option.isNone((yield* read({}, 1, 3000, anonymousView)).answer)).toBe(true);
    }),
  );
  it.effect('drops answers for another context, scope, selection, unit or use', () =>
    Effect.gen(function* mismatch() {
      const optionRef = catalogRef('package-definition', marketId);
      const materials = decision.materialEvidence;
      const otherVerification = 'ccc:display-only:verification:2';
      const mismatches: readonly DecisionChanges[] = [
        {
          materialEvidence: materials.map((entry) =>
            entry.owner === 'COMMERCE_PURCHASING_CONTEXT' ? { ...entry, evidenceRef: otherVerification } : entry,
          ),
          purchasingContext: { ...purchasingContext, verificationRef: otherVerification },
        },
        ...[
          { sourceRevisionRefs: ['2', '1'] },
          { sourceRevisionRefs: ['1'] },
          { businessAt: issuedAt },
          { observedAt: issuedAt },
          { validFrom: instant },
          { validUntil: '2026-12-01T08:00:01.000Z' },
        ].map((change) => ({
          materialEvidence: materials.map((entry) =>
            entry.owner === 'COMMERCE_PURCHASING_CONTEXT' ? { ...entry, ...change } : entry,
          ),
        })),
        { purchasingContext: positive.currentDecision.purchasingContext },
        { materialEvidence: materials.slice(1) },
        {
          materialEvidence: materials.map((entry) =>
            entry.owner === 'COMMERCE_PURCHASING_CONTEXT' ? Struct.omit(entry, ['validUntil']) : entry,
          ),
        },
        {
          materialEvidence: materials.map<(typeof materials)[number]>((entry) =>
            entry.owner === 'CATALOG' ? { ...entry, owner: 'INVENTORY' } : entry,
          ),
        },
        {
          materialEvidence: materials.map<(typeof materials)[number]>((entry) =>
            entry.owner === 'COMMERCE_PURCHASING_CONTEXT' ? { ...entry, evidenceRef: 'unrelated' } : entry,
          ),
        },
        ...[
          { observedAt: '2026-12-01T08:00:00.002Z' },
          { businessAt: '2026-12-01T08:00:00.002Z' },
          { validFrom: 'invalid' },
          { observedAt: 'invalid' },
          { businessAt: 'invalid' },
          { validUntil: 'invalid' },
          { validFrom: '2026-12-01T08:00:00.001Z' },
          { validUntil: '2026-12-01T08:00:00.001Z' },
        ].map((change) => ({
          materialEvidence: materials.map<(typeof materials)[number]>((entry) => ({ ...entry, ...change })),
        })),
        { evaluatedAt: 'invalid' },
        ...[
          { contextRef: 'other' },
          { contextRevision: '2' },
          { dimensions: { ownerRef: 'context', ownerRevisionRef: '1' } },
          { dimensions: { ...dimensions, locale: 'cs-CZ' } },
          { dimensions: { ...dimensions, ownerRevisionRef: 'other' } },
          { dimensions: { ...dimensions, ownerRef: 'other' } },
          { dimensions: { ...dimensions, storefrontRef: 'other' } },
          ...[{ tenantId: marketId }, { marketId: tenantId }, { legalEntityId: tenantId }, { channelId: 'B2B' }].map(
            (change) => ({ scope: { ...scope, ...change } }),
          ),
        ].map((change) => ({ purchasingContext: { ...purchasingContext, ...change } })),
        {
          selection: {
            ...decision.selection,
            packageOption: { contentRevision: { resourceRef: optionRef, revision: 1 }, optionRef },
          },
        },
        {
          selection: {
            ...decision.selection,
            setComposition: { resourceRef: catalogRef('set-composition', marketId), revision: 1 },
          },
        },
        {
          selection: {
            productRef: { ...decision.selection.productRef, tenantId: marketId },
            variantRef: { ...decision.selection.variantRef, tenantId: marketId },
          },
        },
        { quantity: { ...decision.quantity, amount: '3' } },
        { quantity: { ...decision.quantity, unitRef: { ...decision.quantity.unitRef, tenantId: marketId } } },
        { useBoundary: { kind: 'ORDER_COMMITMENT', requiredAt: instant } },
        { authority: 'CURRENT_EXACT_USE' },
        { currentness: 'INDETERMINATE' },
        { useBoundary: { kind: 'INFORMATIONAL', requiredAt: '2026-12-01T07:59:59.000Z' } },
      ];
      for (const changes of mismatches) {
        const { answer, response } = yield* read(changes);
        expect(Option.isNone(answer)).toBe(true);
        expect(response).toMatchObject({
          availability: { outcome: 'INDETERMINATE' },
          notices: [storefrontNotice('AVAILABILITY_INDETERMINATE')],
          productId,
        });
        expect(response.provenance).not.toHaveProperty('availability');
      }
    }),
  );
  it.effect('does not ask with a different selected market, unbound reference or malformed issuance window', () =>
    Effect.gen(function* invalidContext() {
      expect(Option.isNone((yield* read({}, 1, 3000, view, tenantId)).answer)).toBe(true);
      for (const guestEvidenceRef of [`ccc:guest-evidence:${marketId}`, 'ccc:display-only:no-owner-evidence:nonce']) {
        const mismatched = issuedView({ ...guest, guestEvidenceRef });
        expect(Option.isNone((yield* read({}, 1, 3000, mismatched)).answer)).toBe(true);
      }
      if (view.outcome !== 'ISSUED') {
        yield* Effect.die('Expected issued fixture');
        return;
      }
      for (const change of [{ marketContextRef: 'other' }, { operationTime: 'invalid' }, { validUntil: 'invalid' }]) {
        expect(Option.isNone((yield* read({}, 1, 3000, { ...view, ...change })).answer)).toBe(true);
      }
    }),
  );
  it.effect('rejects rollback, deadline equality and expired context on receipt', () =>
    Effect.gen(function* late() {
      for (const [elapsed, budget] of [
        [-1, 3000],
        [1000, 1000],
        [2000, 3000],
      ] as const) {
        expect(Option.isNone((yield* read({}, elapsed, budget)).answer)).toBe(true);
      }
    }),
  );
});
