import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { guestPurchaseRefOf } from '@app/tax-contracts/domain/guest-purchase-binding';
import { isSameExactTaxPurchaseBinding } from '@app/tax-contracts/domain/tax-kernel/purchase-binding';
import { FinalizeOrderTaxPayloadSchema } from '../../shared/actions/order-tax-finalization.ts';
import { isSamePurchaseIdentity } from '../../src/domain/tax-materiality.ts';
import { decodePurchaseBinding, occurrenceInput, purchaseBindingInput } from './tax-domain-fixtures.ts';

const SESSION_A = 'ccc:guest-session:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SESSION_B = 'ccc:guest-session:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const material = { guestSessionRef: SESSION_A, sellingLegalEntityRef: 'selling-legal-entity-1', tenantId: 'tenant-1' };

const guestOf = (guestSessionRef = SESSION_A) =>
  guestPurchaseRefOf({ ...material, guestSessionRef }).pipe(
    Effect.orDie,
    Effect.map((guestPurchaseRef) => ({ _tag: 'GUEST' as const, guestPurchaseRef })),
  );

/** A Counterparty as a final Order Tax request carried it before #2392; the fixture default is a Retail customer. */
const LEGACY_COUNTERPARTY = { _tag: 'COUNTERPARTY' as const, counterpartyRef: 'c-1' };
const decodeFinalPurchase = (input: ReturnType<typeof purchaseBindingInput>) =>
  Schema.decodeUnknownEffect(FinalizeOrderTaxPayloadSchema.fields.candidate.fields.purchase)(input).pipe(Effect.orDie);
const finalPurchaseRoundTrip = (input: ReturnType<typeof purchaseBindingInput>) =>
  decodeFinalPurchase(input).pipe(
    Effect.flatMap(Schema.encodeEffect(FinalizeOrderTaxPayloadSchema.fields.candidate.fields.purchase)),
    Effect.orDie,
  );

describe('TAX binds a Guest purchase without a Purchasing Subject (#2392)', () => {
  it.effect('derives one reference per verified Guest session, Tenant and company, and never carries the session', () =>
    Effect.gen(function* derived() {
      const first = yield* guestPurchaseRefOf(material);
      expect(first).toMatch(/^tax:guest-purchase:[0-9a-f]{64}$/u);
      // The same verified facts give the same reference, so the final and the restored Tax name the same Guest purchase.
      expect(yield* guestPurchaseRefOf(material)).toBe(first);
      // Another session, Tenant or company is another Guest purchase.
      for (const other of [
        { ...material, guestSessionRef: SESSION_B },
        { ...material, tenantId: 'tenant-2' },
        { ...material, sellingLegalEntityRef: 'selling-legal-entity-2' },
      ]) {
        expect(yield* guestPurchaseRefOf(other)).not.toBe(first);
      }
      // The session reference and its identifier stay with Customer Context: TAX keeps a one-way reference only.
      expect(first).not.toContain('aaaaaaaa');
    }),
  );

  it.effect('decodes a Guest binding only with a TAX Guest reference: no session, constant or empty identity', () =>
    Effect.gen(function* decoding() {
      const guest = yield* guestOf();
      expect(
        decodePurchaseBinding(purchaseBindingInput(['o-1'], { purchasingSubject: guest })).purchasingSubject,
      ).toEqual(guest);
      for (const purchasingSubject of [
        { _tag: 'GUEST' },
        { _tag: 'GUEST', guestPurchaseRef: SESSION_A },
        { _tag: 'GUEST', guestPurchaseRef: 'anonymous' },
        { _tag: 'GUEST', guestPurchaseRef: `tax:guest-purchase:${'A'.repeat(64)}` },
        { _tag: 'GUEST', guestPurchaseRef: guest.guestPurchaseRef, purchasingSubjectRef: 'retail-1' },
      ]) {
        const binding = { ...purchaseBindingInput(['o-1']), purchasingSubject };
        if ('purchasingSubjectRef' in purchasingSubject) {
          // An excess field is dropped, never read as a second identity.
          expect(decodePurchaseBinding(binding).purchasingSubject).toEqual(guest);
        } else {
          expect(() => decodePurchaseBinding(binding)).toThrow();
        }
      }
    }),
  );

  it.effect('keeps two Guests with the same lines and price apart, and one Guest apart from a Retail customer', () =>
    Effect.gen(function* apart() {
      const guestA = decodePurchaseBinding(purchaseBindingInput(['o-1'], { purchasingSubject: yield* guestOf() }));
      const guestB = decodePurchaseBinding(
        purchaseBindingInput(['o-1'], { purchasingSubject: yield* guestOf(SESSION_B) }),
      );
      const retail = decodePurchaseBinding(purchaseBindingInput(['o-1']));
      expect(isSameExactTaxPurchaseBinding(guestA, guestA)).toBe(true);
      expect(isSameExactTaxPurchaseBinding(guestA, guestB)).toBe(false);
      expect(isSameExactTaxPurchaseBinding(guestA, retail)).toBe(false);
      expect(isSamePurchaseIdentity(guestA, guestB)).toBe(false);
      // A real sign-in or transfer (#1934) is another purchase: an earlier Guest result is not carried over.
      expect(isSamePurchaseIdentity(guestA, retail)).toBe(false);
      expect(isSamePurchaseIdentity(retail, guestA)).toBe(false);
    }),
  );

  it.effect('does not take the same session for the same purchase: another purchase of that Guest is another one', () =>
    Effect.gen(function* sameSession() {
      const purchasingSubject = yield* guestOf();
      const first = decodePurchaseBinding(purchaseBindingInput(['o-1'], { purchasingSubject }));
      // The same session buys again: the Cart mints other occurrences and Pricing another result.
      const second = decodePurchaseBinding(
        purchaseBindingInput(['o-7'], {
          pricingResultRef: { pricingResultId: 'pricing-result-7', revision: 1 },
          purchaseCandidateRef: 'purchase-7',
          purchasingSubject,
        }),
      );
      expect(isSameExactTaxPurchaseBinding(first, second)).toBe(false);
      expect(isSamePurchaseIdentity(first, second)).toBe(false);
    }),
  );

  it.effect('keeps the Guest purchase identity across a later candidate, shipping and an attached person (#341)', () =>
    Effect.gen(function* attached() {
      const purchasingSubject = yield* guestOf();
      const prospective = decodePurchaseBinding(purchaseBindingInput(['o-1'], { purchasingSubject }));
      // At submission the candidate, the Pricing Result and the shipping source are later revisions; the Guest member stays.
      const final = decodePurchaseBinding(
        purchaseBindingInput(['o-1'], {
          pricingResultRef: { pricingResultId: 'pricing-result-2', revision: 1 },
          purchaseCandidateRef: 'purchase-a-submitted',
          purchasingSubject,
          shippingSourceRef: { revision: 1, shippingAmountId: 'shipping-1' },
        }),
      );
      expect(isSamePurchaseIdentity(prospective, final)).toBe(true);
      expect(isSameExactTaxPurchaseBinding(prospective, final)).toBe(false);
      // A changed quantity of the same Guest is still a different purchase meaning.
      const changed = decodePurchaseBinding(
        purchaseBindingInput(['o-1'], {
          purchaseDemandOccurrences: [{ ...occurrenceInput('o-1'), quantity: { amount: '2', unitRef: 'piece' } }],
          purchasingSubject,
        }),
      );
      expect(isSamePurchaseIdentity(prospective, changed)).toBe(false);
    }),
  );

  it.effect('accepts the Guest binding in the final Order Tax request and still reads earlier v1 bindings', () =>
    Effect.gen(function* final() {
      const purchasingSubject = yield* guestOf();
      expect(
        (yield* decodeFinalPurchase(purchaseBindingInput(['o-1'], { purchasingSubject }))).purchasingSubject,
      ).toStrictEqual(purchasingSubject);
      // Results stored before #2392 name a Retail customer or a Counterparty: they decode and encode back unchanged.
      for (const stored of [
        purchaseBindingInput(['o-1']),
        purchaseBindingInput(['o-1'], { purchasingSubject: LEGACY_COUNTERPARTY }),
      ]) {
        expect(yield* finalPurchaseRoundTrip(stored)).toStrictEqual(stored);
      }
    }),
  );
});
