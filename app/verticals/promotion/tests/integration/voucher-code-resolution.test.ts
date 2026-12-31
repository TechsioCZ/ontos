import { randomUUID } from 'node:crypto';

import {
  PurchasePurposeContextOutcomeSchema,
  PurchasePurposeContextRequestSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { eq } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CartVoucherMeaningSchema } from '../../shared/resources/promotion.ts';
import { createPromotionDraft, publishPromotion } from '../../src/services/lifecycle.service.ts';
import { promotionDrafts, vouchers as voucherTable } from '../../src/services/persistence-schema.service.ts';
import { promotionPersistenceFactory } from '../../src/services/persistence.service.ts';
import { resolveVoucherCode } from '../../src/services/voucher-code-resolution.service.ts';
import type { ResolveVoucherCodeRequest } from '@app/promotion-contracts/resolve-voucher-code';
import { makePersistenceFixture, nativeServices, nextId } from '../support/persistence.fixture.ts';
import type { PersistenceFixture } from '../support/persistence.fixture.ts';
import { asStorefrontWorkload } from '../support/storefront-workload-scope.ts';

/*
 * The Voucher Code to Voucher identity answer (#1957, #894) over the owner's real PostgreSQL, read as the Promotion REQUEST
 * login under row level security of the Tenant and Seller: a code another Tenant holds is invisible, a disabled or ended
 * Voucher is the same answer as an unknown one, and resolving writes nothing, so a refresh consumes nothing. Customer
 * Context answers from a fixture; its own verification has its own tests.
 */
const storefrontId = randomUUID();
const marketId = randomUUID();
const digest = 'c'.repeat(64);
const contextRef = `ccc:purchase:${'x'.repeat(40)}`;
const retained = { reason: 'Voucher code resolution acceptance' };

const seedVoucher = Effect.fn('VoucherCodeResolution.seed')(function* seed(
  fixture: PersistenceFixture,
  input: { readonly code: string; readonly endsInDays?: number },
) {
  const promotionId = yield* nextId;
  const voucherId = yield* nextId;
  const actionInvocationId = yield* nextId;
  yield* fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* seedOwner() {
      const service = yield* promotionPersistenceFactory(transaction, scope);
      const generation = yield* service.lockForWrite;
      const at = yield* service.operationAt;
      const meaning = yield* Schema.decodeUnknownEffect(CartVoucherMeaningSchema)({
        activation: 'VOUCHER',
        benefit: { kind: 'PERCENTAGE', percentage: '10' },
        displayName: 'Voucher code resolution offer',
        effectivePeriod:
          input.endsInDays === undefined
            ? { from: DateTime.formatIso(at) }
            : { from: DateTime.formatIso(at), to: DateTime.formatIso(DateTime.add(at, { days: input.endsInDays })) },
        eligibility: { commercialScopes: [{ channelId: 'B2C', marketId, sellingLegalEntityId: scope.legalEntityId }] },
        family: 'CART_VOUCHER',
        target: 'MERCHANDISE_CART',
      });
      const draft = yield* createPromotionDraft({ meaning, promotionId }, at);
      const attribution = { actionInvocationId, reason: retained.reason };
      yield* service.saveDraft(draft, undefined, attribution);
      const published = yield* publishPromotion(draft, { expectedVersion: 1, operationAt: at });
      yield* service.savePublication(published, attribution);
      yield* service.provisionVoucher(
        {
          ...retained,
          actionInvocationId: yield* nextId,
          normalizedCode: input.code,
          promotionId,
          voucherId,
        },
        at,
      );
      yield* service.bump(generation);
    }),
  );
  return { promotionId, voucherId };
});

const resolveAs = (
  fixture: PersistenceFixture,
  input: {
    readonly code: string;
    readonly daysLater?: number;
    readonly marketId?: string;
    readonly target?: ResolveVoucherCodeRequest['target'];
  },
) =>
  fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* resolve() {
      const persistence = yield* promotionPersistenceFactory(transaction, scope);
      const claim = yield* Schema.decodeUnknownEffect(PurchasePurposeContextRequestSchema)({
        candidateDigest: digest,
        operation: 'PREPARE',
        purpose: 'PURCHASE',
        scope: {
          channelId: 'B2C',
          holder: {
            continuity: {
              guestEvidenceRef: `ccc:guest-evidence:${randomUUID()}`,
              guestSessionRef: `ccc:guest-session:${randomUUID()}`,
            },
            kind: 'GUEST',
          },
          marketId: input.marketId ?? marketId,
          sellingLegalEntityId: scope.legalEntityId,
          storefrontId,
          tenantId: scope.tenantId,
        },
      });
      return yield* resolveVoucherCode(
        { claim, contextRef, target: input.target ?? { kind: 'CART' }, voucherCode: input.code },
        {
          isAdmitted: () => Effect.succeed(true),
          loadOwnerState: Effect.gen(function* load() {
            const state = yield* persistence.loadVoucherCodeState(input.code);
            return input.daysLater === undefined
              ? state
              : { ...state, at: DateTime.add(state.at, { days: input.daysLater }) };
          }),
          scope: asStorefrontWorkload({ ...scope, trustedStorefrontId: storefrontId }),
          verifyContext: (verifying, _ref) =>
            Effect.succeed(
              Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
                _tag: 'PURCHASE_CONTEXT_VERIFIED',
                evidence: {
                  candidateDigest: verifying.candidateDigest,
                  contextRef,
                  contextRevision: 'purchase-purpose.v1',
                  currentness: {
                    evaluatedAt: '2099-01-01T00:00:00.000Z',
                    validFrom: '2000-01-01T00:00:00.000Z',
                    validTo: '2100-01-01T00:00:00.000Z',
                  },
                  operation: verifying.operation,
                  purpose: verifying.purpose,
                  scope: verifying.scope,
                  subjectAuthority: {
                    guestSessionRef:
                      verifying.scope.holder.kind === 'GUEST' ? verifying.scope.holder.continuity.guestSessionRef : '',
                    kind: 'GUEST',
                    revision: 1,
                  },
                },
              }),
            ),
        },
      );
    }),
  );

const ownerFacts = (fixture: PersistenceFixture) =>
  fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* facts() {
      const persistence = yield* promotionPersistenceFactory(transaction, scope);
      return {
        generation: yield* persistence.generation(),
        promotions: yield* persistence.loadPromotions(),
        vouchers: yield* persistence.loadVouchers(),
      };
    }),
  );

const classesScenario = Effect.gen(function* classes() {
  const fixture = yield* makePersistenceFixture();
  const active = yield* seedVoucher(fixture, { code: 'summer' });
  yield* seedVoucher(fixture, { code: 'ends-soon', endsInDays: 1 });
  yield* seedVoucher(fixture, { code: 'switched-off' });
  yield* fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* disable() {
      const persistence = yield* promotionPersistenceFactory(transaction, scope);
      const vouchers = yield* persistence.loadVouchers();
      const target = yield* Effect.fromOption(
        Option.fromUndefinedOr(vouchers.find((voucher) => voucher.normalizedCode === 'switched-off')),
      );
      yield* persistence.disableVoucher(
        target.voucherId,
        { ...retained, actionInvocationId: yield* nextId },
        yield* persistence.operationAt,
      );
    }),
  );
  const shipping = yield* resolveAs(fixture, { code: 'summer', target: { kind: 'SHIPPING' } });
  expect(shipping).toStrictEqual({ candidateDigest: digest, status: 'NOT_APPLICABLE_TO_TARGET' });
  const otherMarket = yield* resolveAs(fixture, { code: 'summer', marketId: randomUUID() });
  expect(otherMarket).toStrictEqual({ candidateDigest: digest, status: 'NOT_APPLICABLE_TO_TARGET' });
  expect(yield* resolveAs(fixture, { code: 'summer' })).toMatchObject({
    status: 'RESOLVED',
    voucherRef: { resourceId: active.voucherId },
  });
  const disabled = yield* resolveAs(fixture, { code: 'switched-off' });
  const before = yield* resolveAs(fixture, { code: 'ends-soon' });
  const expired = yield* resolveAs(fixture, { code: 'ends-soon', daysLater: 2 });
  expect(before.status).toBe('RESOLVED');
  expect(disabled).toStrictEqual({ candidateDigest: digest, status: 'INVALID_CODE' });
  expect(expired).toStrictEqual(disabled);
  expect(yield* resolveAs(fixture, { code: '   ' })).toStrictEqual(disabled);
});

const fillOwnerSet = (
  transaction: ScopedTransactionExecutor,
  ownerSet: 'vouchers' | 'promotions',
  template: typeof promotionDrafts.$inferSelect,
  count: number,
) =>
  ownerSet === 'vouchers'
    ? transaction.insert(voucherTable).values(
        Array.from({ length: count }, () => ({
          actionInvocationId: randomUUID(),
          actorPrincipalId: template.actorPrincipalId,
          normalizedCode: randomUUID(),
          promotionId: template.promotionId,
          reason: retained.reason,
          recordedAt: template.recordedAt,
          tenantId: template.tenantId,
          voucherId: randomUUID(),
        })),
      )
    : transaction.insert(promotionDrafts).values(
        Array.from({ length: count }, () => ({
          ...template,
          actionInvocationId: randomUUID(),
          promotionId: randomUUID(),
        })),
      );

const checkOwnerLimit = Effect.fn('VoucherCodeResolution.limit')(function* ownerLimit(
  ownerSet: 'vouchers' | 'promotions',
) {
  const fixture = yield* makePersistenceFixture();
  const active = yield* seedVoucher(fixture, { code: 'active' });
  yield* fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* verifyBoundary() {
      const persistence = yield* promotionPersistenceFactory(transaction, scope);
      const [draft] = yield* transaction
        .select()
        .from(promotionDrafts)
        .where(eq(promotionDrafts.promotionId, active.promotionId));
      const template = yield* Effect.fromNullishOr(draft);
      yield* fillOwnerSet(transaction, ownerSet, template, 999);
      const state = yield* persistence.loadVoucherCodeState('active');
      expect(state.vouchers).toMatchObject([{ voucherId: active.voucherId }]);
      expect(state.promotions).toMatchObject([{ promotionId: active.promotionId }]);
      yield* fillOwnerSet(transaction, ownerSet, template, 1);
      for (const code of ['active', 'unknown', '   ']) {
        expect(yield* Effect.flip(persistence.loadVoucherCodeState(code))).toMatchObject({
          code: 'promotion_persistence_unavailable',
        });
      }
    }),
  );
});

it.layer(nativeServices, { excludeTestServices: true })(
  'Voucher Code resolution on native PostgreSQL under the request role',
  (suite) => {
    suite.effect('resolves each Tenant its own Voucher and never sees a code or a row of another Tenant', () =>
      Effect.gen(function* tenants() {
        const first = yield* makePersistenceFixture();
        const second = yield* makePersistenceFixture();
        const own = yield* seedVoucher(first, { code: 'shared10' });
        const foreign = yield* seedVoucher(second, { code: 'shared10' });
        const onlyForeign = yield* seedVoucher(second, { code: 'onlyb' });
        const a = yield* resolveAs(first, { code: ' SHARED10 ' });
        const b = yield* resolveAs(second, { code: 'shared10' });
        expect(a).toMatchObject({ status: 'RESOLVED', voucherRef: { resourceId: own.voucherId } });
        expect(b).toMatchObject({ status: 'RESOLVED', voucherRef: { resourceId: foreign.voucherId } });
        expect(own.voucherId).not.toBe(foreign.voucherId);
        // The foreign Tenant's code is, for this Tenant, exactly an unknown one.
        const probe = yield* resolveAs(first, { code: 'onlyb' });
        const unknown = yield* resolveAs(first, { code: 'nobody-has-this' });
        expect(probe).toStrictEqual({ candidateDigest: digest, status: 'INVALID_CODE' });
        expect(probe).toStrictEqual(unknown);
        expect(yield* resolveAs(second, { code: 'onlyb' })).toMatchObject({
          status: 'RESOLVED',
          voucherRef: { resourceId: onlyForeign.voucherId },
        });
      }),
    );

    suite.effect(
      'says not applicable for another target or Market, and invalid for a disabled or ended Voucher',
      () => classesScenario,
    );

    for (const ownerSet of ['vouchers', 'promotions'] as const) {
      suite.effect(`resolves at 1000 ${ownerSet} but fails closed at 1001`, () => checkOwnerLimit(ownerSet));
    }

    suite.effect(
      'writes nothing: resolving and refreshing consume no usage and leave every owner row and the generation as they were',
      () =>
        Effect.gen(function* refresh() {
          const fixture = yield* makePersistenceFixture();
          yield* seedVoucher(fixture, { code: 'refresh10' });
          const before = yield* ownerFacts(fixture);
          const first = yield* resolveAs(fixture, { code: 'refresh10' });
          const again = yield* resolveAs(fixture, { code: 'refresh10' });
          const third = yield* resolveAs(fixture, { code: 'REFRESH10' });
          expect(first.status).toBe('RESOLVED');
          expect([again.status, third.status]).toStrictEqual(['RESOLVED', 'RESOLVED']);
          expect(yield* ownerFacts(fixture)).toStrictEqual(before);
        }),
    );
  },
);
