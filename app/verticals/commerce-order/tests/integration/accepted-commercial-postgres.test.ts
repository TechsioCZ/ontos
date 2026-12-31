import { CommitDirectSchema } from '../../shared/domain/direct-order.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { TestClock } from 'effect/testing';
import { Layer, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { prepareOrderCommitmentAction } from '../../src/actions/prepare-order-commitment.action.ts';
import { commitOrderAction } from '../../src/actions/commit-order.action.ts';
import { directBundleHash } from '../../src/services/direct-order-persistence.ts';
import { orderDetailRows, readGrantedOrderLine } from '../../src/services/order-staff-records.ts';
import { directOrderInput, submissionFor } from '../support/direct-order.ts';
import { inScope, orderRecordsLayer } from '../support/order-records-database.ts';

import { eq } from 'drizzle-orm';
import { PricingAcceptedOrderHandoffWireSchema } from '@app/pricing-contracts/domain/accepted-order-handoff';
import { finalizationIntents } from '../../src/db/schema.ts';
import { acceptedPricing } from '../support/accepted-pricing.ts';
import { orderCandidateQuotation } from '../support/pricing-candidate-evidence.ts';
import { scopeOf, freshScope, request, history } from '../support/direct-order-database.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

it.layer(Layer.merge(orderRecordsLayer({ makeTestDatabaseFromClient, makeTestPgClient }), standInDatabaseClock), {
  excludeTestServices: true,
  timeout: 120_000,
})((suite) => {
  suite.effect('rejects a rehashed bundle charging GROSS shipping VAT twice', () =>
    Effect.gen(function* repeatedVat() {
      const scope = yield* freshScope;
      const { prepare } = yield* directOrderInput(scope);
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      const { commercial } = prepare.bundle;
      const bundle = {
        ...prepare.bundle,
        commercial: {
          ...commercial,
          includedShippingTax: { ...commercial.includedShippingTax, amount: '0' },
          payable: { ...commercial.payable, amount: '1326.18' },
        },
      };
      const binding = { ...prepare.binding, bundleHash: yield* directBundleHash(bundle) };
      expect(yield* request(scope, (s) => s.prepare({ binding, bundle })).pipe(Effect.flip)).toMatchObject({
        code: 'order_commitment_conflict',
      });
    }),
  );
  suite.effect('refuses 210 minus 10 CZK without the Promotion application set even after rehashing', () =>
    Effect.gen(function* abbreviatedPromotion() {
      const scope = yield* freshScope;
      const { prepare } = yield* directOrderInput(scope, 'RETAIL', 'incomplete', 'NET');
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      const { commercial } = prepare.bundle;
      const { pricing } = commercial;
      const { breakdown } = pricing;
      const bundle = {
        ...prepare.bundle,
        commercial: {
          ...commercial,
          pricing: {
            ...pricing,
            breakdown: {
              ...breakdown,
              baseLineTotal: { ...breakdown.baseLineTotal, amount: '210' },
              promotionAllocationTotal: { ...breakdown.promotionAllocationTotal, amount: '-10' },
            },
            promotionResultRef: 'prom-1',
          },
        },
      };
      const binding = { ...prepare.binding, bundleHash: yield* directBundleHash(bundle) };
      expect(yield* request(scope, (s) => s.prepare({ binding, bundle })).pipe(Effect.flip)).toMatchObject({
        code: 'order_commitment_conflict',
      });
      expect(yield* history(scope)).toEqual([]);
    }),
  );
  for (const [basis, payable, tax] of [
    ['NET', '348.51', '49.51'],
    ['GROSS', '332', '47.02'],
  ] as const) {
    suite.effect(`retains mixed VAT, normalized length and a packaged set with ${basis} shipping`, () =>
      Effect.gen(function* mixed() {
        const scope = yield* freshScope;
        const { commit, prepare } = yield* directOrderInput(scope, 'RETAIL', 'mixed', basis);
        const submission = yield* submissionFor(prepare.bundle);
        yield* request(scope, (s) => s.receive(submission));
        const { bundle } = prepare;
        const { commercial } = bundle;
        if (commercial.delivery === null) {
          throw new Error('Missing selected offer');
        }
        const { delivery } = commercial;
        for (const change of [{ displayBasis: 'NET' as const }, { displayMinor: 1 }]) {
          const changed = { ...bundle, commercial: { ...commercial, delivery: { ...delivery, ...change } } };
          expect(yield* directBundleHash(changed)).not.toBe(prepare.binding.bundleHash);
          yield* request(scope, (s) => s.prepare({ ...prepare, bundle: changed })).pipe(Effect.flip);
        }
        expect(yield* request(scope, (s) => s.prepare(prepare))).toMatchObject({ status: 'READY' });
        const governed = { currency: 'CZK', minor: 20_000 };
        expect(prepareOrderCommitmentAction.descriptor.accessAmount?.(prepare, scope)).toEqual(governed);
        expect(commitOrderAction.descriptor.accessAmount?.(commit, scope)).toEqual(governed);
        for (const amountMinor of [20_000, 29_900]) {
          const { payment } = commit.proofs;
          const short = { ...payment, amountMinor, condition: { ...payment.condition, coveredMinor: amountMinor } };
          expect(
            yield* request(scope, (s) => s.record({ ...commit.proofs, payment: short })).pipe(Effect.flip),
          ).toMatchObject({ code: 'order_commitment_conflict' });
        }
        yield* request(scope, (s) => s.record(commit.proofs));
        const purchaseValue = yield* Schema.decodeUnknownEffect(Schema.toType(CommitDirectSchema.fields.purchaseValue))(
          {
            ...commit.purchaseValue,
            monetaryAmount: { ...commit.purchaseValue.monetaryAmount, amount: '199' },
          },
        );
        expect(yield* request(scope, (s) => s.commit({ ...commit, purchaseValue })).pipe(Effect.flip)).toMatchObject({
          code: 'order_commitment_conflict',
        });
        expect(yield* request(scope, (s) => s.outcome(commit.binding))).toMatchObject({ status: 'READY' });
        const { result } = yield* request(scope, (s) => s.commit(commit));
        const detail = (lineId?: string) =>
          inScope(scope, (tx) => orderDetailRows(tx, result.orderRef.resourceId, lineId));
        expect(yield* history(scope)).toMatchObject([{ bundle: { commercial: { delivery } } }]);
        const rows = yield* detail();
        expect(rows).toMatchObject([
          {
            record: {
              delivery: {
                shippingCharge: {
                  amount: '99',
                  amountBasis: basis,
                  currency: 'CZK',
                  displayBasis: 'GROSS',
                  displayMinor: basis === 'NET' ? 11_551 : 9900,
                },
              },
              lines: [
                {
                  lineId: 'line-1',
                  normalization: { quantity: '125', rule: { id: 'QuantityRule', revision: 2 }, unit: 'cm' },
                  occurrenceId: 'occurrence-1',
                  publishedLineValue: { amount: '100' },
                  quantity: '1.25',
                  taxUnits: [{ ratePercent: '21', unitId: 'unit-0' }],
                  unit: 'm',
                },
                {
                  lineId: 'line-2',
                  occurrenceId: 'occurrence-2',
                  packageOption: {
                    content: { id: 'PackageContent', revision: 2 },
                    option: { id: 'PackageOption', revision: 2 },
                    quantity: '2',
                    unit: 'pcs',
                  },
                  publishedLineValue: { amount: '100' },
                  set: {
                    components: [{ quantity: '0.5', unit: 'm', variant: { id: 'variant-1', revision: 2 } }],
                    composition: { id: 'SetComposition', revision: 2 },
                  },
                  taxUnits: [{ ratePercent: '12', unitId: 'unit-1' }],
                },
              ],
              payable: { amount: payable, currency: 'CZK' },
              purchaseTaxTotal: { amount: tax, currency: 'CZK' },
              purchaseValue: { amount: '200', currency: 'CZK' },
            },
          },
        ]);
        const orderId = result.orderRef.resourceId;
        const grant = {
          allowed: true,
          legalEntityId: commit.binding.legalEntityId,
          lineId: 'line-2',
          orderId,
          principalId: scope.principalId,
          tenantId: scope.tenantId,
        };
        const select = (lineId?: string, id = orderId) =>
          inScope(scope, (tx) => readGrantedOrderLine(tx, scope, id, lineId, grant));
        expect(yield* select('line-2')).toEqual(rows[0]?.record.lines[1]);
        expect(yield* select('line-1')).toBeNull();
        expect(yield* select()).toBeNull();
        expect(yield* select('line-2', 'other')).toBeNull();
        for (const line of rows[0]?.record.lines ?? []) {
          expect((yield* detail(line.lineId))[0]?.record.lines).toEqual([line]);
        }
      }),
    );
  }
  suite.effect('adopts Pricing #789 with ordered Promotion allocations and replays after expiry', () =>
    Effect.flatMap(Layer.build(TestClock.layer()), (clock) =>
      Effect.gen(function* promoted() {
        yield* TestClock.setTime(Date.parse('2026-09-28T12:00:07.000Z'));
        const { binding: candidate } = orderCandidateQuotation;
        const scope = scopeOf(candidate.tenantId, candidate.commercialScope.sellingLegalEntityId);
        const { commit, prepare } = yield* directOrderInput(scope, 'RETAIL', 'promo', 'promotion');
        const submission = yield* submissionFor(prepare.bundle);
        yield* request(scope, (s) => s.receive(submission));
        yield* request(scope, (s) => s.prepare(prepare));
        const abbreviated = acceptedPricing(prepare.bundle, commit.binding);
        expect(
          yield* request(scope, (s) => s.record({ ...commit.proofs, pricing: abbreviated })).pipe(Effect.flip),
        ).toMatchObject({ code: 'order_commitment_conflict' });
        yield* request(scope, (s) => s.record(commit.proofs));
        const { result } = yield* request(scope, (s) => s.commit(commit));
        yield* TestClock.adjust('1 day');
        expect(yield* request(scope, (s) => s.commit(commit))).toEqual({ first: false, result });
        const [stored] = yield* inScope(scope, (tx) =>
          tx
            .select({ result: finalizationIntents.result })
            .from(finalizationIntents)
            .where(eq(finalizationIntents.intentId, commit.proofs.requestId)),
        );
        const proofs = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(CommitDirectSchema.fields.proofs))(
          stored?.result,
        );
        expect(proofs.pricing).toEqual(commit.proofs.pricing);
        const handoff = yield* Schema.decodeUnknownEffect(PricingAcceptedOrderHandoffWireSchema)(proofs.pricing);
        expect(handoff.acceptedAt).toBe('2026-09-28T12:00:01.000Z');
        expect(handoff.terms.sourceEvidence.preRound.rawComposition.promotionComposition).toMatchObject({
          composition: {
            promotion: {
              applicationSet: {
                applications: [{ allocations: [{ amount: '10', occurrenceId: 'line-779' }], layer: 'CART' }],
                cartRanking: { policyRevision: 7 },
              },
              ownerDecisionRevision: 'promotion-r779',
            },
          },
        });
        const [order] = yield* history(scope);
        expect(order?.acceptedAt.epochMilliseconds).toBe(Date.parse(prepare.bundle.orderCommitmentTime));
        expect(order?.committedAt.epochMilliseconds).toBe(Date.parse('2026-09-28T12:00:07.000Z'));
        const [row] = yield* inScope(scope, (tx) => orderDetailRows(tx, result.orderRef.resourceId));
        expect(row?.record).toMatchObject({
          lines: [{ publishedLineValue: { amount: '60' } }],
          payable: { amount: '72.60' },
          purchaseValue: { amount: '60' },
        });
        expect(JSON.stringify(row?.record)).not.toContain('promotion-proof-779');
      }).pipe(Effect.provideContext(clock)),
    ),
  );
  suite.effect('keeps accepted B2B terms, address and contacts after their sources change and proofs expire', () =>
    Effect.flatMap(Layer.build(TestClock.layer()), (clock) =>
      Effect.gen(function* independentHistory() {
        const scope = yield* freshScope;
        const { commit, prepare } = yield* directOrderInput(scope, 'COUNTERPARTY', 'terms', 'invoice');
        const submission = yield* submissionFor(prepare.bundle);
        yield* request(scope, (s) => s.receive(submission));
        yield* request(scope, (s) => s.prepare(prepare));
        yield* request(scope, (s) => s.record(commit.proofs));
        const { result } = yield* request(scope, (s) => s.commit(commit));
        const detail = inScope(scope, (tx) => orderDetailRows(tx, result.orderRef.resourceId));
        const before = yield* detail;
        const { buyer } = prepare.bundle.purchase;
        const original = { partyId: buyer.partyId, profileId: buyer.profileId };
        const grant = {
          allowed: true,
          legalEntityId: commit.binding.legalEntityId,
          lineId: 'line-1',
          orderId: result.orderRef.resourceId,
          principalId: scope.principalId,
          tenantId: scope.tenantId,
        };
        const read = inScope(scope, (tx) => readGrantedOrderLine(tx, scope, grant.orderId, grant.lineId, grant));
        expect(yield* read).toEqual(before[0]?.record.lines[0]);
        const { commercial, purchase } = prepare.bundle;
        expect(before).toMatchObject([
          {
            record: {
              invoiceAddress: purchase.invoiceRecipient.address,
              lines: [{ language: 'cs', name: 'Stůl' }],
              paymentMethod: 'DEFERRED_INVOICE',
            },
          },
        ]);
        // Change the publishers' input objects independently of the stored JSON. No publisher is available on read.
        const { resolution } = commercial.payment;
        if (!('definition' in resolution) || commercial.delivery === null) {
          return yield* Effect.fail('Missing terms or offer');
        }
        Object.assign(resolution.definition, {
          name: '60 dní',
          semantics: { ...resolution.definition.semantics, days: 60 },
        });
        Object.assign(buyer, { partyId: 'corrected', profileId: 'replacement' });
        Object.assign(commercial.pricing.lines[0].publishedLineValue, { amount: '1500' });
        Object.assign(purchase.invoiceRecipient.address, { street: 'Main 2' });
        Object.assign(purchase.confirmation, { email: 'new@example.test' });
        Object.assign(purchase.lines[0], { language: 'en', name: 'Desk' });
        Object.assign(commercial.delivery, { name: 'Other', price: { amount: '200', currency: 'CZK' } });
        yield* TestClock.adjust('1 day');
        expect(yield* detail).toEqual(before);
        expect(yield* read).toEqual(before[0]?.record.lines[0]);
        grant.allowed = false;
        expect(yield* read).toBeNull();
        expect(yield* history(scope)).toMatchObject([
          {
            bundle: {
              commercial: {
                delivery: { language: 'cs', name: 'Kurýr', price: { amount: '99' } },
                payment: {
                  name: 'Faktura',
                  resolution: { definition: { name: '30 dní', semantics: { days: 30, kind: 'NET_DAYS' } } },
                },
                pricing: { lines: [{ publishedLineValue: { amount: '1000' } }] },
              },
              purchase: {
                buyer: original,
                confirmation: { email: 'buyer@example.test', purpose: 'ORDER_CONFIRMATION' },
                invoiceRecipient: { address: { street: 'Main 1' } },
              },
            },
            orderRef: result.orderRef,
          },
        ]);
        return yield* Effect.void;
      }).pipe(Effect.provideContext(clock)),
    ),
  );
  suite.effect('keeps distinct cuts and identical occurrences, a free item and no Delivery Offer', () =>
    Effect.gen(function* configured() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope, 'GUEST', 'cuts', 'cuts');
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      yield* request(scope, (s) => s.prepare(prepare));
      yield* request(scope, (s) => s.record(commit.proofs));
      const { result } = yield* request(scope, (s) => s.commit(commit));
      const orderId = result.orderRef.resourceId;
      const [row] = yield* inScope(scope, (tx) => orderDetailRows(tx, orderId));
      expect(yield* history(scope)).toMatchObject([
        { bundle: { commercial: { delivery: null }, purchase: { lines: prepare.bundle.purchase.lines } } },
      ]);
      expect(row?.record.delivery).toEqual({ kind: 'DELIVERY_NOT_REQUIRED' });
      expect(row?.record.deliveryAddress).toBeUndefined();
      expect(row?.record.lines).toMatchObject(
        prepare.bundle.purchase.lines.map((line, index) => ({
          configuration: [
            { choiceKey: 'length', definition: { id: 'cut', revision: 2 }, unit: 'm', value: index === 1 ? '2' : '1' },
          ],
          lineId: line.lineId,
          occurrenceId: line.occurrenceId,
          publishedLineValue: { amount: index === 1 ? '0' : '100', currency: 'CZK' },
          quantity: '1',
          selectionId: line.selectionId,
          taxUnits: [{ unitId: `unit-${index}` }],
          unit: 'pcs',
          variant: { id: 'variant-1' },
        })),
      );
      const grant = {
        allowed: true,
        legalEntityId: commit.binding.legalEntityId,
        lineId: 'line-2',
        orderId,
        principalId: scope.principalId,
        tenantId: scope.tenantId,
      };
      const read = (id: string) => inScope(scope, (tx) => readGrantedOrderLine(tx, scope, orderId, id, grant));
      expect(yield* read('line-2')).toEqual(row?.record.lines[1]);
      expect(yield* read('line-1')).toBeNull();
      expect(yield* read('variant-1')).toBeNull();
    }),
  );
  suite.effect('retains a zero-priced delivery with its method and goods VAT', () =>
    Effect.gen(function* free() {
      const scope = yield* freshScope;
      const { commit, prepare } = yield* directOrderInput(scope, 'GUEST', 'free', 'free');
      const submission = yield* submissionFor(prepare.bundle);
      yield* request(scope, (s) => s.receive(submission));
      yield* request(scope, (s) => s.prepare(prepare));
      yield* request(scope, (s) => s.record(commit.proofs));
      const { result } = yield* request(scope, (s) => s.commit(commit));
      expect(yield* inScope(scope, (tx) => orderDetailRows(tx, result.orderRef.resourceId))).toMatchObject([
        {
          record: {
            delivery: { method: 'HOME_DELIVERY', shippingCharge: { amount: '0', currency: 'CZK', displayMinor: 0 } },
            payable: { amount: '1210' },
            purchaseTaxTotal: { amount: '210.00' },
          },
        },
      ]);
    }),
  );
});
