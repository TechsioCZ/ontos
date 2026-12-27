import { Array as Arr, DateTime, Effect, pipe, Schema, Struct } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { DirectBundleSchema, DirectProofsSchema, validDirectProofs } from '../../shared/domain/direct-order.ts';
import type { CommitDirect, DirectBundle } from '../../shared/domain/direct-order.ts';
import { directBundleHash } from '../../src/services/direct-order-persistence.ts';
import { acceptedPricing } from '../support/accepted-pricing.ts';
import { directOrderInput } from '../support/direct-order.ts';
import { verifiedScope } from '../support/verified-gateway-scope.ts';

type Proofs = CommitDirect['proofs'];
type Item = Proofs['items'][number];

// T is 10:00:00. The support issues every guarantee after T and the Gate uses them at 10:00:07.
const T = Date.parse('2026-12-27T10:00:00.000Z');
const scope = verifiedScope();
const ConfirmationId = Schema.String.pipe(Schema.brand('ConfirmationId'));
const ProductId = Schema.String.pipe(Schema.brand('ProductId'));
const ProofId = Schema.String.pipe(Schema.brand('ProofId'));
const ReservationId = Schema.String.pipe(Schema.brand('ReservationId'));
const VariantId = Schema.String.pipe(Schema.brand('VariantId'));
const purchase = Effect.fn('DirectProofsTest.purchase')(function* purchase(
  key = 'one',
  scenario: 'card' | 'GROSS' = 'card',
) {
  yield* TestClock.setTime(T + 7000);
  const { commit, prepare } = yield* directOrderInput(scope, 'RETAIL', key, scenario);
  return { bundle: prepare.bundle, commit, use: yield* DateTime.now };
});
const present = <A>(value: A) => Effect.orDie(Effect.fromNullishOr(value));
const at = (base: DateTime.Utc, millis: number) => DateTime.add(base, { milliseconds: millis });
const accepts = (commit: CommitDirect, bundle: DirectBundle, proofs: Proofs, use: DateTime.Utc) =>
  validDirectProofs({ ...commit, proofs }, bundle, DateTime.formatIso(use));
const items = (proofs: Proofs, change: (item: Item, index: number) => Item): Proofs => ({
  ...proofs,
  items: pipe(proofs.items, Arr.map(change)),
});
const stock = (proofs: Proofs, change: Partial<Item['inventory']>, index?: number) =>
  items(proofs, (item, position) =>
    index === undefined || index === position ? { ...item, inventory: { ...item.inventory, ...change } } : item,
  );
const sale = (proofs: Proofs, index: number, change: Partial<Item['assortment']>) =>
  items(proofs, (item, position) =>
    position === index ? { ...item, assortment: { ...item.assortment, ...change } } : item,
  );
const parts = (proofs: Proofs, index: number, components?: Item['components']) =>
  items(proofs, (item, position) => {
    if (position !== index) {
      return item;
    }
    const rest = Struct.omit(item, ['components']);
    return components === undefined ? rest : { ...rest, components };
  });

// Gives the Set a second required component; every guarantee is re-bound to the changed Bundle.
const twoComponentSet = Effect.fn('DirectProofsTest.twoComponentSet')(function* twoComponentSet() {
  const { bundle: original, commit, use } = yield* purchase('two-parts', 'GROSS');
  const [fabric, set] = original.purchase.lines;
  const [part] = set?.set?.components ?? [];
  if (set?.set === undefined || part === undefined) {
    return yield* Effect.die('The mixed purchase must contain a Set');
  }
  const extra = {
    ...part,
    membership: { ...part.membership, productId: 'product-3', variantId: 'variant-3' },
    product: { ...part.product, id: 'product-3' },
    variant: { ...part.variant, id: 'variant-3' },
  };
  const bundle = yield* Schema.decodeUnknownEffect(Schema.toType(DirectBundleSchema))({
    ...original,
    purchase: {
      ...original.purchase,
      lines: [fabric, { ...set, set: { ...set.set, components: [part, extra] } }],
    },
  });
  const bundleHash = yield* directBundleHash(bundle);
  const binding = { ...commit.binding, bundleHash };
  const bind = <A extends { readonly bundleHash: string }>(value: A) => ({ ...value, bundleHash });
  const bound = items(commit.proofs, (item) => {
    const { assortment, components, inventory } = item;
    return {
      ...item,
      assortment: bind(assortment),
      inventory: bind(inventory),
      ...(components && { components: pipe(components, Arr.map(bind)) }),
    };
  });
  const [, setItem] = bound.items;
  const [covered] = setItem?.components ?? [];
  if (covered === undefined) {
    return yield* Effect.die('The Set proof must carry its component proof');
  }
  const second = {
    ...covered,
    productId: ProductId.make('product-3'),
    proofId: ProofId.make('sale-2-component-2'),
    variantId: VariantId.make('variant-3'),
  };
  const proofs = yield* Schema.decodeUnknownEffect(Schema.toType(DirectProofsSchema))({
    ...bound,
    binding,
    payment: bind(commit.proofs.payment),
    pricing: acceptedPricing(bundle, binding),
  });
  return { bundle, commit: { ...commit, binding }, covered, proofs, second, use };
});

describe('direct Order proof coverage', () => {
  it.effect('covers every line, including a Set, with one Reservation, Confirmation and Protection', () =>
    Effect.gen(function* oneReservation() {
      const { bundle, commit, use } = yield* purchase('mixed', 'GROSS');
      const { proofs } = commit;
      expect(proofs.items).toHaveLength(2);
      expect(new Set(proofs.items.map(({ inventory }) => inventory.reservationId)).size).toBe(1);
      expect(accepts(commit, bundle, proofs, use)).toBe(true);
      // A second Reservation, Confirmation or Protection for one line splits the Attempt's single stock obligation.
      const [{ inventory }] = proofs.items;
      const splits: readonly Partial<Item['inventory']>[] = [
        { reservationId: ReservationId.make('reservation-2') },
        { confirmationId: ConfirmationId.make('confirmation-2') },
        { proofId: ProofId.make('protection-2') },
        { issuedAt: at(inventory.issuedAt, 1) },
        { expiresAt: at(inventory.expiresAt, -1) },
        { confirmationExpiresAt: at(use, 30_000) },
      ];
      for (const change of splits) {
        expect(accepts(commit, bundle, stock(proofs, change, 1), use)).toBe(false);
      }
      // The shared Reservation must cover each occurrence in its exact Quantity and Unit.
      expect(accepts(commit, bundle, stock(proofs, { quantity: '0.5' }, 1), use)).toBe(false);
      expect(accepts(commit, bundle, stock(proofs, { unit: 'cm' }, 0), use)).toBe(false);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('never lets a guarantee for another Attempt cover the same goods at the same price', () =>
    Effect.gen(function* foreignAttempt() {
      const { bundle, commit, use } = yield* purchase('a');
      const other = (yield* purchase('b')).commit.proofs;
      const { proofs } = commit;
      const [mine] = proofs.items;
      const [theirs] = other.items;
      expect(accepts(commit, bundle, proofs, use)).toBe(true);
      for (const foreign of [
        stock(proofs, theirs.inventory),
        sale(proofs, 0, theirs.assortment),
        { ...proofs, payment: other.payment },
        stock(proofs, { attemptId: theirs.inventory.attemptId }),
        stock(proofs, { bundleHash: theirs.inventory.bundleHash }),
        sale(proofs, 0, { attemptId: theirs.assortment.attemptId }),
      ]) {
        expect(accepts(commit, bundle, foreign, use)).toBe(false);
      }
      expect(mine.inventory.reservationId).not.toBe(theirs.inventory.reservationId);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('admits a Set only with its own proof for the Set and each required component', () =>
    Effect.gen(function* setComposition() {
      const { bundle, commit, covered, proofs, second, use } = yield* twoComponentSet();
      const foreign = (yield* purchase('foreign', 'GROSS')).commit.binding.attemptId;
      expect(accepts(commit, bundle, parts(proofs, 1, [covered, second]), use)).toBe(true);
      expect(accepts(commit, bundle, parts(proofs, 1, [second, covered]), use)).toBe(true);
      const [fabric] = proofs.items;
      const set = yield* present(proofs.items[1]);
      const refused: readonly Proofs[] = [
        // A parent-only check or a proof for one component never stands in for a missing sibling.
        parts(proofs, 1),
        parts(proofs, 1, [covered]),
        parts(proofs, 1, [covered, covered]),
        parts(proofs, 1, [covered, { ...second, proofId: covered.proofId }]),
        // The Set's own proof or the proof of the same fabric bought on another occurrence is not a component proof.
        parts(proofs, 1, [covered, { ...second, proofId: set.assortment.proofId }]),
        parts(proofs, 1, [{ ...covered, proofId: fabric.assortment.proofId }, second]),
        parts(proofs, 1, [covered, { ...second, variantRevision: second.variantRevision + 1 }]),
        parts(proofs, 1, [covered, { ...second, productId: covered.productId }]),
        // Each constituent proof keeps its own Attempt binding and validity; a current Set proof renews nothing.
        parts(proofs, 1, [covered, { ...second, attemptId: foreign }]),
        parts(proofs, 1, [covered, { ...second, expiresAt: use }]),
        parts(proofs, 1, [covered, { ...second, issuedAt: DateTime.makeUnsafe(T - 1) }]),
        // A component proof never belongs to a line that is not a Set.
        parts(parts(proofs, 1, [covered, second]), 0, [{ ...second, proofId: ProofId.make('sale-1-component-1') }]),
      ];
      for (const changed of refused) {
        expect(accepts(commit, bundle, changed, use)).toBe(false);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('judges every guarantee at its actual use, with an exclusive end and nothing issued before T', () =>
    Effect.gen(function* actualUse() {
      const { bundle, commit, use } = yield* purchase();
      const { proofs } = commit;
      const end = at(use, 10_000);
      const shorter = {
        payment: { ...proofs, payment: { ...proofs.payment, expiresAt: end } },
        protection: stock(proofs, { expiresAt: end }),
        sale: sale(proofs, 0, { expiresAt: end }),
      };
      for (const shortened of Object.values(shorter)) {
        // The earlier success says nothing about the actual write after a wait.
        expect(accepts(commit, bundle, shortened, use)).toBe(true);
        expect(accepts(commit, bundle, shortened, at(end, -1))).toBe(true);
        expect(accepts(commit, bundle, shortened, end)).toBe(false);
      }
      const beforeT = DateTime.makeUnsafe(T - 1);
      for (const early of [
        { ...proofs, payment: { ...proofs.payment, issuedAt: beforeT } },
        sale(proofs, 0, { issuedAt: beforeT }),
        stock(proofs, { confirmationIssuedAt: beforeT }),
        // A guarantee cannot be used before the Gate verified it.
        stock(proofs, { verifiedAt: at(use, 1) }),
        sale(proofs, 0, { verifiedAt: at(use, 1) }),
      ]) {
        expect(accepts(commit, bundle, early, use)).toBe(false);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('keeps a Protection established in time after its Confirmation expires, never one established late', () =>
    Effect.gen(function* protection() {
      const { bundle, commit, use } = yield* purchase();
      const { proofs } = commit;
      const [{ inventory }] = proofs.items;
      const until = yield* present(inventory.confirmationExpiresAt);
      const from = yield* present(inventory.confirmationIssuedAt);
      // Established at 10:00:04 inside the Confirmation window; the write after its expiry is still protected.
      expect(accepts(commit, bundle, proofs, at(until, 1))).toBe(true);
      expect(accepts(commit, bundle, stock(proofs, { issuedAt: at(until, -1), verifiedAt: until }), at(until, 1))).toBe(
        true,
      );
      for (const late of [
        stock(proofs, { issuedAt: until, verifiedAt: at(until, 1) }),
        stock(proofs, { issuedAt: at(from, -1) }),
      ]) {
        expect(accepts(commit, bundle, late, at(until, 2))).toBe(false);
      }
      // Proof sets recorded before the Confirmation window was retained stay readable but never commit.
      const legacy = Struct.omit(inventory, ['confirmationExpiresAt', 'confirmationIssuedAt']);
      const retained = items(proofs, (item) => ({ ...item, inventory: legacy }));
      const encoded = Schema.encodeSync(Schema.toCodecJson(DirectProofsSchema))(retained);
      expect(Schema.decodeUnknownSync(Schema.toCodecJson(DirectProofsSchema))(encoded)).toEqual(retained);
      expect(accepts(commit, bundle, retained, use)).toBe(false);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect('applies each owner lifetime and accepts only a renewed proof for the same Attempt and Bundle', () =>
    Effect.gen(function* ownerLifetime() {
      const { bundle, commit, use } = yield* purchase();
      const { proofs } = commit;
      const [{ assortment }] = proofs.items;
      const bounded = (millis: number) =>
        sale(proofs, 0, { expiresAt: at(assortment.issuedAt, millis), kind: 'COMMITMENT_CONFIRMATION' });
      expect(accepts(commit, bundle, bounded(30_000), use)).toBe(true);
      expect(accepts(commit, bundle, bounded(30_001), use)).toBe(false);
      // A Current PURCHASE proof follows its owner's validity rather than the bounded thirty seconds.
      expect(accepts(commit, bundle, sale(proofs, 0, { expiresAt: at(assortment.issuedAt, 60_000) }), use)).toBe(true);
      const payment = (millis: number) => ({
        ...proofs,
        payment: { ...proofs.payment, expiresAt: at(proofs.payment.issuedAt, millis) },
      });
      expect(accepts(commit, bundle, payment(900_000), use)).toBe(true);
      expect(accepts(commit, bundle, payment(900_001), use)).toBe(false);
      expect(accepts(commit, bundle, payment(999), use)).toBe(false);
      // The original bounded Confirmation lapses at 10:00:14; the issuer may renew it only for this Attempt and Bundle.
      const lapsed = sale(proofs, 0, { expiresAt: at(use, 7000), kind: 'COMMITMENT_CONFIRMATION' });
      const later = at(use, 8000);
      const renewal = {
        expiresAt: at(later, 20_000),
        issuedAt: at(later, -500),
        kind: 'COMMITMENT_CONFIRMATION',
        proofId: ProofId.make('sale-1-renewed'),
        verifiedAt: at(later, -100),
      } as const;
      expect(accepts(commit, bundle, lapsed, later)).toBe(false);
      expect(accepts(commit, bundle, sale(lapsed, 0, renewal), later)).toBe(true);
      const changed = (yield* purchase('changed')).commit.binding.bundleHash;
      expect(accepts(commit, bundle, sale(lapsed, 0, { ...renewal, bundleHash: changed }), later)).toBe(false);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
