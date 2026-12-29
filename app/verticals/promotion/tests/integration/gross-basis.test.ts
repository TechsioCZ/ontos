import { randomUUID } from 'node:crypto';

import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { PRICING_PURPOSE_DECISION_CONTEXT_PREFIX } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { PricingPromotionSourceBasisSchema } from '@app/pricing-contracts/domain/promotion-application-set';
import { PurchasePurposeGrossBasisVerificationResponseSchema } from '@app/tax-contracts/domain/purchase-purpose-gross-basis-contracts';
import { DateTime, Effect, Layer, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { PromotionEvaluationRequestSchema } from '../../shared/apis/preview-promotions.ts';
import type { PromotionEvaluationRequest } from '../../shared/apis/preview-promotions.ts';
import { PromotionMeaningSchema } from '../../shared/resources/promotion.ts';
import { PromotionEvaluationFailure, promotionEvaluationFactory } from '../../src/services/evaluation.service.ts';
import {
  PromotionBasisPartyFactSource,
  PromotionExternalFactSourceLive,
  unownedBasisPartyFacts,
} from '../../src/services/external-facts.service.ts';
import { createPromotionDraft, publishPromotion } from '../../src/services/lifecycle.service.ts';
import { promotionPersistenceFactory } from '../../src/services/persistence.service.ts';
import { VoucherResolutionFailure } from '../../src/services/voucher.service.ts';
import { askTaxGross } from '../../src/services/tax-gross-basis.service.ts';
import type { TaxGrossAnswer } from '../../src/services/tax-gross-basis.service.ts';
import { makePersistenceFixture, nativeServices, nextId } from '../support/persistence.fixture.ts';
import type { PersistenceFixture } from '../support/persistence.fixture.ts';

/*
 * The B2C merchandise basis of a Voucher through the PRODUCTION external-facts source (PO decision H4, #1957, #894, #1808),
 * over the owner's real PostgreSQL read as the Promotion request login under row level security. Pricing's module identity is
 * signed here and TAX's answer is scripted at the published-client boundary of the declared call (the verification Read's
 * response); TAX's own Read is proven in its own tests. Nothing else is faked: the Voucher, its lifecycle and the
 * selection are Promotion's own rows and rules.
 */
const DIGEST = 'a'.repeat(64);
const GUEST_SESSION = 'ccc:guest-session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GUEST_EVIDENCE = 'ccc:guest-evidence:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const EVIDENCE_REF = `tax:gross-basis:${'d'.repeat(64)}`;
const reason = 'GROSS basis acceptance';

const externalLayer = PromotionExternalFactSourceLive.pipe(
  Layer.provide(Layer.succeed(PromotionBasisPartyFactSource, unownedBasisPartyFacts)),
);

/** Pricing's module identity as Shell signs it: the only module that may state a basis to Promotion. */
const asPricing = <Scope extends OperationalScope>(scope: Scope): Scope =>
  trustVerifiedGatewayPrincipalContext({ ...scope }, 'c'.repeat(64), undefined, {
    appId: 'pricing',
    buildMarker: 'test-build',
    principalId: scope.principalId,
  });

const meaningOf = (
  input: { readonly activation: 'AUTOMATIC' | 'VOUCHER'; readonly percentage: string },
  scope: OperationalScope,
  at: DateTime.Utc,
) =>
  Schema.decodeUnknownEffect(PromotionMeaningSchema)({
    activation: input.activation,
    benefit: { kind: 'PERCENTAGE', percentage: input.percentage },
    displayName: `GROSS basis ${input.activation} ${input.percentage}`,
    effectivePeriod: { from: DateTime.formatIso(at) },
    eligibility: {
      commercialScopes: [{ channelId: 'B2C', marketId: 'cz', sellingLegalEntityId: scope.legalEntityId }],
    },
    family: input.activation === 'VOUCHER' ? 'CART_VOUCHER' : 'AUTOMATIC_CART',
    target: 'MERCHANDISE_CART',
  });

/** Seeds a published cart Promotion (a Voucher with a code, or an automatic one) and returns its identities. */
const seedPromotion = (
  fixture: PersistenceFixture,
  input: { readonly activation: 'AUTOMATIC' | 'VOUCHER'; readonly percentage: string },
) =>
  fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* seed() {
      const promotionId = yield* nextId;
      const voucherId = yield* nextId;
      const service = yield* promotionPersistenceFactory(transaction, scope);
      const generation = yield* service.lockForWrite;
      const at = yield* service.operationAt;
      const meaning = yield* meaningOf(input, scope, at);
      const draft = yield* createPromotionDraft({ meaning, promotionId }, at);
      const attribution = { actionInvocationId: yield* nextId, reason };
      yield* service.saveDraft(draft, undefined, attribution);
      yield* service.savePublication(
        yield* publishPromotion(draft, { expectedVersion: 1, operationAt: at }),
        attribution,
      );
      if (input.activation === 'VOUCHER') {
        yield* service.provisionVoucher(
          {
            ...attribution,
            actionInvocationId: yield* nextId,
            normalizedCode: `code-${voucherId}`,
            promotionId,
            voucherId,
          },
          at,
        );
      }
      yield* service.bump(generation);
      return { promotionId, voucherId };
    }),
  );

const rank = (fixture: PersistenceFixture, orderedPromotionIds: readonly string[]) =>
  fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* ranking() {
      const service = yield* promotionPersistenceFactory(transaction, scope);
      const generation = yield* service.lockForWrite;
      yield* service.setRanking(
        'CART',
        orderedPromotionIds,
        0,
        { actionInvocationId: yield* nextId, reason },
        yield* service.operationAt,
      );
      yield* service.bump(generation);
    }),
  );

const scopeOf = (fixture: PersistenceFixture) =>
  fixture.prepareOwner((_transaction, scope) =>
    Effect.succeed({ legalEntityId: scope.legalEntityId ?? '', tenantId: scope.tenantId }),
  );

/** One B2C Guest purchase of one line, as Pricing states it to Promotion. */
const requestOf = (
  company: { readonly legalEntityId: string; readonly tenantId: string },
  occurrenceId: string,
  cartVoucherId?: string,
  channelId: 'B2B' | 'B2C' = 'B2C',
) =>
  Schema.decodeUnknownEffect(PromotionEvaluationRequestSchema)({
    purchase: {
      commercialScope: { channelId, marketId: 'cz', sellingLegalEntityId: company.legalEntityId },
      currencyCode: 'CZK',
      occurrences: [
        {
          occurrenceId,
          quantity: {
            amount: '1',
            unitRef: {
              moduleId: 'commerce.catalog',
              resourceId: randomUUID(),
              resourceType: 'commerce.catalog.product-unit',
              tenantId: company.tenantId,
            },
          },
          selection: {
            productRef: {
              moduleId: 'commerce.catalog',
              resourceId: randomUUID(),
              resourceType: 'commerce.catalog.product',
              tenantId: company.tenantId,
            },
            variantRef: {
              moduleId: 'commerce.catalog',
              resourceId: randomUUID(),
              resourceType: 'commerce.catalog.variant',
              tenantId: company.tenantId,
            },
          },
        },
      ],
      purchaseRef: `commerce.pricing:purchase:${randomUUID()}`,
      purchasingContext: {
        accessDecision: { decisionRef: 'access', decisionRevision: '1' },
        actor: { guestEvidenceRef: GUEST_EVIDENCE, guestSessionRef: GUEST_SESSION, kind: 'GUEST' },
        commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
        contextRef: `${PRICING_PURPOSE_DECISION_CONTEXT_PREFIX}${DIGEST}`,
        contextRevision: 'purchase-purpose.v1',
        currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
        subject: { guestEvidenceRef: GUEST_EVIDENCE, guestSessionRef: GUEST_SESSION, kind: 'GUEST' },
      },
      tenantId: company.tenantId,
    },
    voucherChoices: cartVoucherId === undefined ? { product: [] } : { cartVoucherId, product: [] },
  });

/** The GROSS basis Pricing hands over: TAX's lines, TAX's reference and the window of both, around the owner's own clock. */
const grossBasisOf = (
  request: PromotionEvaluationRequest,
  at: DateTime.Utc,
  change: { readonly amount?: string; readonly candidateDigest?: string } = {},
) =>
  Schema.decodeUnknownEffect(PricingPromotionSourceBasisSchema)({
    amountBasis: 'GROSS',
    currencyCode: 'CZK',
    grossEvidence: {
      candidateDigest: change.candidateDigest ?? DIGEST,
      evidenceRef: EVIDENCE_REF,
      validUntil: DateTime.formatIso(DateTime.add(at, { minutes: 5 })),
    },
    lines: request.purchase.occurrences.map(({ occurrenceId }) =>
      change.amount === undefined
        ? { amount: '1210', netAmount: '1000', occurrenceId, taxAmount: '210' }
        : { amount: change.amount, netAmount: change.amount, occurrenceId, taxAmount: '0' },
    ),
    observedAt: DateTime.formatIso(DateTime.subtract(at, { seconds: 5 })),
    pricingCompositionRef: 'commerce.pricing:composition:gross',
    pricingCompositionRevision: 'gross-r1',
    purchaseRef: request.purchase.purchaseRef,
    validUntil: DateTime.formatIso(DateTime.add(at, { minutes: 1 })),
  });

/** What TAX's verification Read answers for this statement; the holder is the Guest unless a test states another. */
const taxStated = (
  request: PromotionEvaluationRequest,
  at: DateTime.Utc,
  change: {
    readonly amount?: string;
    readonly candidateDigest?: string;
    readonly holder?: object;
    readonly validUntil?: DateTime.Utc;
  } = {},
) =>
  Schema.decodeUnknownEffect(PurchasePurposeGrossBasisVerificationResponseSchema)({
    candidateDigest: change.candidateDigest ?? DIGEST,
    currencyCode: 'CZK',
    displayMode: 'GROSS',
    evidenceRef: EVIDENCE_REF,
    holder: change.holder ?? { guestSessionRef: GUEST_SESSION, kind: 'GUEST' },
    lines: request.purchase.occurrences.map(({ occurrenceId }) =>
      change.amount === undefined
        ? { amount: '1210', netAmount: '1000', occurrenceId, taxAmount: '210' }
        : { amount: change.amount, netAmount: change.amount, occurrenceId, taxAmount: '0' },
    ),
    observedAt: DateTime.formatIso(DateTime.subtract(at, { seconds: 5 })),
    pricingTermsRef: `pricing:terms:${'b'.repeat(64)}`,
    status: 'CURRENT',
    validUntil: DateTime.formatIso(change.validUntil ?? DateTime.add(at, { minutes: 5 })),
  }).pipe(
    Effect.map((answer): TaxGrossAnswer =>
      answer.status === 'CURRENT' ? { kind: 'CURRENT', stated: answer } : { kind: 'NOT_CURRENT' },
    ),
  );

interface Evaluation {
  readonly basis?: 'NET' | 'NONE' | 'GROSS';
  readonly digest?: string;
  readonly tax: (request: PromotionEvaluationRequest, at: DateTime.Utc) => Effect.Effect<Option.Option<TaxGrossAnswer>>;
}

/** Pricing's question to the Promotion evaluation of this owner, with TAX's answer as the declared call gave it. */
const evaluate = (fixture: PersistenceFixture, request: PromotionEvaluationRequest, how: Evaluation) =>
  fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* evaluation() {
      const services = yield* promotionEvaluationFactory(transaction, asPricing(scope));
      const at = yield* services.persistence.operationAt;
      const taxGross = Option.getOrUndefined(yield* how.tax(request, at));
      const basis =
        how.basis === 'NONE'
          ? undefined
          : yield* grossBasisOf(request, at, how.digest === undefined ? {} : { candidateDigest: how.digest });
      const operations = yield* services.withPricingBasis(basis, taxGross);
      return yield* operations.evaluation.evaluateMerchandise(request);
    }),
  );

const LONG_OVER = DateTime.makeUnsafe('2000-01-01T00:00:00.000Z');
const taxSays =
  (change: Parameters<typeof taxStated>[2] = {}): Evaluation['tax'] =>
  (request, at) =>
    taxStated(request, at, change).pipe(Effect.orDie, Effect.map(Option.some));

const facts = (fixture: PersistenceFixture) =>
  fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* snapshot() {
      const persistence = yield* promotionPersistenceFactory(transaction, scope);
      return {
        generation: yield* persistence.generation(),
        promotions: yield* persistence.loadPromotions(),
        vouchers: yield* persistence.loadVouchers(),
      };
    }),
  );

const failureOf = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.result(effect).pipe(
    Effect.flatMap((result) =>
      Result.isFailure(result) ? Effect.succeed(result.failure) : Effect.die('Expected a failure'),
    ),
  );

it.layer(Layer.merge(nativeServices, externalLayer), { excludeTestServices: true })(
  'Promotion takes a B2C GROSS basis only from TAX (PO decision H4)',
  (suite) => {
    suite.effect('applies a valid Voucher to the GROSS lines TAX verified, and a refresh consumes nothing', () =>
      Effect.gen(function* applied() {
        const fixture = yield* makePersistenceFixture();
        const company = yield* scopeOf(fixture);
        const { promotionId, voucherId } = yield* seedPromotion(fixture, { activation: 'VOUCHER', percentage: '10' });
        yield* rank(fixture, [promotionId]);
        const request = yield* requestOf(company, yield* nextId, voucherId);
        const before = yield* facts(fixture);
        const first = yield* evaluate(fixture, request, { tax: taxSays() });
        const again = yield* evaluate(fixture, request, { tax: taxSays() });
        expect(first.result).toMatchObject({
          basis: { mode: 'GROSS_TAX_INCLUSIVE', source: { kind: 'B2C_LAUNCH' } },
          lines: [{ inputAmount: '1210' }],
          outcome: 'APPLIED',
        });
        // 10% of the GROSS 1210: the benefit is computed by Promotion on TAX's amount.
        expect(first.result.applications[0]).toMatchObject({ appliedBenefit: '121' });
        expect(again.result.applications.map(({ appliedBenefit }) => appliedBenefit)).toStrictEqual(['121']);
        expect(yield* facts(fixture)).toStrictEqual(before);
      }),
    );

    suite.effect(
      'states a Voucher the explicit priority ranks below the winner as LOST_ON_PRIORITY, never invalid',
      () =>
        Effect.gen(function* lost() {
          const fixture = yield* makePersistenceFixture();
          const company = yield* scopeOf(fixture);
          const automatic = yield* seedPromotion(fixture, { activation: 'AUTOMATIC', percentage: '20' });
          const voucher = yield* seedPromotion(fixture, { activation: 'VOUCHER', percentage: '10' });
          yield* rank(fixture, [automatic.promotionId, voucher.promotionId]);
          const request = yield* requestOf(company, yield* nextId, voucher.voucherId);
          const answer = yield* evaluate(fixture, request, { tax: taxSays() });
          expect(answer.result.applications[0]).toMatchObject({ appliedBenefit: '242' });
          expect(answer.result.notApplicable).toMatchObject([{ reason: 'LOST_ON_PRIORITY' }]);
        }),
    );

    suite.effect(
      'answers no applicable offer when no Promotion reaches the GROSS purchase, and invalid for an unknown Voucher',
      () =>
        Effect.gen(function* none() {
          const fixture = yield* makePersistenceFixture();
          const company = yield* scopeOf(fixture);
          const empty = yield* evaluate(fixture, yield* requestOf(company, yield* nextId), { tax: taxSays() });
          expect(empty.result).toMatchObject({ applications: [], outcome: 'PROVEN_NONE' });
          const unknown = yield* failureOf(
            evaluate(fixture, yield* requestOf(company, yield* nextId, yield* nextId), { tax: taxSays() }),
          );
          expect(unknown).toBeInstanceOf(VoucherResolutionFailure);
        }),
    );

    suite.effect(
      'refuses evidence for another candidate, another holder, another line amount or an expired window',
      () =>
        Effect.gen(function* refuses() {
          const fixture = yield* makePersistenceFixture();
          const company = yield* scopeOf(fixture);
          const { promotionId, voucherId } = yield* seedPromotion(fixture, { activation: 'VOUCHER', percentage: '10' });
          yield* rank(fixture, [promotionId]);
          const request = yield* requestOf(company, yield* nextId, voucherId);

          const cases: readonly Evaluation[] = [
            // TAX says it stated this reference for another candidate than the purchase names
            { tax: taxSays({ candidateDigest: 'f'.repeat(64) }) },
            // TAX says it stated it for another holder
            {
              tax: taxSays({
                holder: { guestSessionRef: 'ccc:guest-session:cccccccc-cccc-4ccc-8ccc-cccccccccccc', kind: 'GUEST' },
              }),
            },
            // TAX's lines differ from the ones Pricing handed over
            { tax: taxSays({ amount: '1000' }) },
            // TAX's statement is over by the owner's own clock
            { tax: taxSays({ validUntil: LONG_OVER }) },
            // the basis names another candidate than the purchase
            { digest: 'e'.repeat(64), tax: taxSays({ candidateDigest: 'e'.repeat(64) }) },
            // TAX answers that it does not stand behind the reference
            { tax: () => Effect.succeed(Option.some<TaxGrossAnswer>({ kind: 'NOT_CURRENT' })) },
          ];
          for (const how of cases) {
            const refused = yield* failureOf(evaluate(fixture, request, how));
            expect(refused).toBeInstanceOf(PromotionEvaluationFailure);
            expect(refused).toMatchObject({ code: 'UNVERIFIABLE' });
          }
        }),
    );

    suite.effect(
      'is unavailable, never a zero discount, when TAX cannot answer, and missing without TAX or without a GROSS basis',
      () =>
        Effect.gen(function* outage() {
          const fixture = yield* makePersistenceFixture();
          const company = yield* scopeOf(fixture);
          const { promotionId, voucherId } = yield* seedPromotion(fixture, { activation: 'VOUCHER', percentage: '10' });
          yield* rank(fixture, [promotionId]);
          const request = yield* requestOf(company, yield* nextId, voucherId);
          const unavailable = yield* failureOf(
            evaluate(fixture, request, {
              tax: () => Effect.succeed(Option.some<TaxGrossAnswer>({ kind: 'UNAVAILABLE' })),
            }),
          );
          expect(unavailable).toBeInstanceOf(PromotionEvaluationFailure);
          expect(unavailable).toMatchObject({ code: 'UNAVAILABLE' });
          // TAX was never asked: the basis is missing, as it was before TAX could state one
          expect(
            yield* failureOf(evaluate(fixture, request, { tax: () => Effect.succeed(Option.none()) })),
          ).toMatchObject({
            code: 'BASIS_MISSING',
          });
          // Pricing stated no basis at all (nor its NET): a B2C purchase has none
          expect(yield* failureOf(evaluate(fixture, request, { basis: 'NONE', tax: taxSays() }))).toMatchObject({
            code: 'BASIS_MISSING',
          });
        }),
    );

    suite.effect(
      'leaves a B2B purchase without a basis: no owner proves the agreements, and a GROSS basis never stands in',
      () =>
        Effect.gen(function* business() {
          const fixture = yield* makePersistenceFixture();
          const company = yield* scopeOf(fixture);
          const request = yield* requestOf(company, yield* nextId, undefined, 'B2B');
          expect(yield* failureOf(evaluate(fixture, request, { tax: taxSays() }))).toMatchObject({
            code: 'BASIS_MISSING',
          });
        }),
    );

    suite.effect('asks TAX only for a GROSS basis the purchase can name, as the holder and candidate it is for', () =>
      Effect.gen(function* asks() {
        const fixture = yield* makePersistenceFixture();
        const company = yield* scopeOf(fixture);
        const request = yield* requestOf(company, yield* nextId);
        const at = yield* fixture.prepareOwner((transaction, scope) =>
          promotionPersistenceFactory(transaction, scope).pipe(Effect.flatMap((service) => service.operationAt)),
        );
        const basis = yield* grossBasisOf(request, at);
        const asked: unknown[] = [];
        const stated = yield* taxStated(request, at);
        const script = (answers: boolean) =>
          askTaxGross(request.purchase, basis, (verification) => {
            asked.push(verification);
            return Effect.succeed(answers && stated.kind === 'CURRENT' ? Option.some(stated.stated) : Option.none());
          });
        expect(yield* script(true)).toMatchObject(Option.some({ kind: 'CURRENT' }));
        expect(asked).toMatchObject([
          {
            candidateDigest: DIGEST,
            evidenceRef: EVIDENCE_REF,
            holder: { guestSessionRef: GUEST_SESSION, kind: 'GUEST' },
          },
        ]);
        // a call that did not answer is an outage
        expect(yield* script(false)).toStrictEqual(Option.some({ kind: 'UNAVAILABLE' }));
        // a NET basis, or none, is never put to TAX
        asked.length = 0;
        expect(
          yield* askTaxGross(request.purchase, undefined, () => Effect.die('TAX must not be asked')),
        ).toStrictEqual(Option.none());
        // a basis for another candidate than the purchase names is never put to TAX either
        const foreign = yield* grossBasisOf(request, at, { candidateDigest: 'f'.repeat(64) });
        expect(yield* askTaxGross(request.purchase, foreign, () => Effect.die('TAX must not be asked'))).toStrictEqual(
          Option.some({ kind: 'NOT_CURRENT' }),
        );
        expect(asked).toStrictEqual([]);
      }),
    );
  },
);
