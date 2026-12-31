import { randomUUID } from 'node:crypto';

import { CartDraftSchema } from '@app/commerce-cart-contracts/domain/cart-draft';
import { candidateDigestOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import type { CartChangeCandidateMaterial } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { Layer, ConfigProvider, Effect, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { sealCartCandidateReceipt } from '../../src/services/cart-candidate-receipt.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { unavailableHandoffPorts } from '../../src/services/cart-handoff-ports.ts';
import type { CartHandoffPortSet } from '../../src/services/cart-handoff-ports.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import type { CandidateRequest } from '../../src/services/cart-owner-ports.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { approvingPorts } from '../support/cart-owner-fixtures.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import { scriptedPricing } from '../support/cart-pricing-terms.ts';
import { contextRef, l1bHarness, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1992, #1993, #1995, #1996 against a real PostgreSQL: the handoffs of one exact revision to Delivery, Checkout, the
 * direct-path final submission and the Order commitment. Every recipient authority is a typed port; the default of each
 * is unavailable and releases nothing.
 */

const harness = () =>
  l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });
type Harness = Effect.Success<ReturnType<typeof harness>>;

const portsWith = (overrides: Partial<CartHandoffPortSet>): CartHandoffPortSet => ({
  ...unavailableHandoffPorts,
  ...overrides,
});
const authorized: Partial<CartHandoffPortSet> = {
  recipient: { verify: () => Effect.succeed({ status: 'AUTHORIZED' }) },
};
const request = (scope: ReturnType<Harness['principalScope']>) => ({
  compositionRevision: 'rev-1',
  contextRef,
  scope,
});
const cartWithTwoIdenticalOccurrences = (h: Harness, scope: ReturnType<Harness['principalScope']>) =>
  Effect.gen(function* twoOccurrences() {
    const first = yield* h.submit(principalA, scope, noCart, h.addIndependent(variant(1), '1.5'));
    return yield* h.submit(
      principalA,
      scope,
      { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 },
      h.addIndependent(variant(1), '1.5'),
    );
  });

const noCalls = (): CandidateRequest['occurrences'][] => [];

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'hands the exact revision to Delivery with independent occurrences and no commitment, and fails closed (#1992)',
    () =>
      Effect.gen(function* deliveryOffer() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const ack = yield* cartWithTwoIdenticalOccurrences(h, scope);
        const asked = (ports: Partial<CartHandoffPortSet>, overrides = {}) =>
          h.inHandoff(principalA, { overrides, ports: portsWith(ports) }, (service) =>
            service.deliveryOfferInput(request(scope)),
          );
        const handed = yield* asked(authorized, { pricing: scriptedPricing({ amount: '100' }) });
        expect(handed.kind).toBe('SOURCE');
        if (handed.kind !== 'SOURCE') {
          return;
        }
        expect(handed.source).toMatchObject({
          cartRef: ack.cartRef,
          creates: { approval: 'NONE', commitment: 'NONE', orderCommitmentTime: 'NONE', reservation: 'NONE' },
          goodsPricing: { currencyCode: 'CZK' },
          purpose: 'DELIVERY_OFFER',
          revision: 2,
          shipping: 'NOT_DETERMINED',
        });
        expect(handed.source.occurrences.map(({ requested }) => requested.amount)).toEqual(['1.5', '1.5']);
        expect(new Set(handed.source.occurrences.map(({ occurrenceId }) => occurrenceId)).size).toBe(2);
        // an unavailable or denying recipient authority releases nothing; the default port is unavailable
        expect(yield* Effect.flip(asked({}))).toMatchObject({ code: 'cart_authority_unavailable' });
        expect(
          yield* Effect.flip(asked({ recipient: { verify: () => Effect.succeed({ status: 'DENIED' }) } })),
        ).toMatchObject({ code: 'cart_authority_denied' });
        // a lost customer authority stops it as well, and nothing was ever written
        expect(
          yield* Effect.flip(
            asked(authorized, { purchasingContext: { verify: () => Effect.succeed({ status: 'NOT_AUTHORIZED' }) } }),
          ),
        ).toMatchObject({ code: 'cart_authority_denied' });
        expect(yield* h.revisionRows(ack.cartRef.resourceId)).toHaveLength(2);
        // a Cart that does not exist yet has no source to hand over
        const nobody = h.principalScope('20000000-0000-4000-8000-0000000000c3');
        const none = yield* h.inHandoff(
          '20000000-0000-4000-8000-0000000000c3',
          { ports: portsWith(authorized) },
          (service) => service.deliveryOfferInput(request(nobody)),
        );
        expect(none).toEqual({ kind: 'NO_OPEN_CART' });
      }),
  );

  suite.effect(
    'hands the moved revision to Delivery after a change between two handoffs, so an earlier offer cannot pass for the new purchase (#1992)',
    () =>
      Effect.gen(function* movedBetweenHandoffs() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const price = { pricing: scriptedPricing({ amount: '100' }) };
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'), price);
        const handOver = () =>
          h.inHandoff(principalA, { overrides: price, ports: portsWith(authorized) }, (service) =>
            service.deliveryOfferInput(request(scope)),
          );
        const sourceOf = (handoff: Effect.Success<ReturnType<typeof handOver>>) =>
          handoff.kind === 'SOURCE' ? Effect.succeed(handoff.source) : Effect.die('The Cart must hand over its source');
        const earlier = yield* handOver().pipe(Effect.flatMap(sourceOf));
        const [held] = earlier.occurrences;
        expect(earlier).toMatchObject({ revision: 1 });
        // The packaging changed after the handoff, before Delivery answered: one pack became two.
        const moved = yield* h.submit(
          principalA,
          scope,
          { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 },
          { kind: 'CHANGE', occurrenceId: held?.occurrenceId ?? '', quantity: { amount: '2', unitRef: h.unit } },
          price,
        );
        expect(moved).toMatchObject({ outcome: 'UPDATED', revision: 2 });
        const later = yield* handOver().pipe(Effect.flatMap(sourceOf));
        // The new handoff names the new revision and the new quantity; what was handed before still names revision 1 and one
        // pack, so a consumer comparing the revision it holds with the Cart's finds the offer built on it no longer current.
        expect(later).toMatchObject({ cartRef: first.cartRef, revision: 2 });
        expect(later.occurrences.map(({ requested }) => requested.amount)).toEqual(['2']);
        expect(earlier.occurrences.map(({ requested }) => requested.amount)).toEqual(['1']);
        expect(later.occurrences[0]?.occurrenceId).not.toBe(held?.occurrenceId);
        // Handing over decides nothing for Delivery and writes nothing: two revisions only, both from the customer's changes.
        expect(yield* h.revisionRows(first.cartRef.resourceId)).toHaveLength(2);
        expect(later.creates).toMatchObject({ commitment: 'NONE', reservation: 'NONE' });
      }),
  );

  suite.effect(
    'enters Checkout only on the exact READY revision, leaves the Cart OPEN and stops on a moved revision (#1995)',
    () =>
      Effect.gen(function* checkout() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const price = { amount: '100' };
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'), {
          pricing: scriptedPricing(price),
        });
        const enter = (revision: number, ports: Partial<CartHandoffPortSet> = authorized, overrides = {}) =>
          h.inHandoff(
            principalA,
            { overrides: { pricing: scriptedPricing(price), ...overrides }, ports: portsWith(ports) },
            (service) => service.checkoutEntry(request(scope), revision),
          );
        const entered = yield* enter(1);
        expect(entered.decision).toEqual({ kind: 'ENTER', stays: 'OPEN' });
        expect(entered.source).toMatchObject({ purpose: 'CHECKOUT_ENTRY', revision: 1 });
        // entering writes nothing: the Cart is OPEN at the same revision and no time was fixed
        expect((yield* h.revisionRows(first.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
        // another tab changed the Cart: the revision shown is never sent, nor silently replaced
        yield* h.submit(
          principalA,
          scope,
          { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 },
          h.add(variant(2), '1'),
          {
            pricing: scriptedPricing(price),
          },
        );
        expect((yield* enter(1)).decision).toEqual({ currentRevision: 2, kind: 'REVISION_CHANGED' });
        expect((yield* enter(2)).decision).toEqual({ kind: 'ENTER', stays: 'OPEN' });
        // with the revision unchanged, a changed price blocks and a lost authority refuses
        const repriced = yield* enter(2, authorized, { pricing: scriptedPricing({ amount: '90' }) });
        expect(repriced.decision.kind).toBe('BLOCKED');
        expect(repriced.decision.kind === 'BLOCKED' && repriced.decision.blockers.map(({ code }) => code)).toContain(
          'PRICE_RECONFIRMATION',
        );
        expect(
          (yield* enter(2, authorized, {
            purchasingContext: { verify: () => Effect.succeed({ status: 'NOT_AUTHORIZED' }) },
          })).decision,
        ).toEqual({ kind: 'REFUSED', reason: 'AUTHORITY_DENIED' });
        expect((yield* enter(2, {})).decision).toEqual({ kind: 'REFUSED', reason: 'AUTHORITY_UNAVAILABLE' });
        expect((yield* h.revisionRows(first.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN', 'OPEN']);
      }),
  );

  suite.effect(
    'gives the direct-path output from stored revisions after the close, and refuses a substituted revision (#1993)',
    () =>
      Effect.gen(function* directPath() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const ack = yield* cartWithTwoIdenticalOccurrences(h, scope);
        yield* h.closeCart(principalA, scope, ack.cartRef, ack.revision);
        // a close that is no recorded final submission (inactivity, transfer, repeat) gives no output
        expect(
          (yield* h.inHandoff(principalA, { ports: portsWith(authorized) }, (service) =>
            service.directPathOutput(request(scope), { cartRef: ack.cartRef, closingRevision: 3, sourceRevision: 2 }),
          )).kind,
        ).toBe('NOT_FOUND');
        yield* h.recordFinalSubmission({
          buyer: principalA,
          cartId: ack.cartRef.resourceId,
          closingRevision: 3,
          sourceRevision: 2,
          time: '2026-12-21T10:00:00.000Z',
        });
        const output = (target: { closingRevision: number; sourceRevision: number }, ports = authorized, as = scope) =>
          h.inHandoff(principalA, { ports: portsWith(ports) }, (service) =>
            service.directPathOutput(request(as), { cartRef: ack.cartRef, ...target }),
          );
        const given = yield* output({ closingRevision: 3, sourceRevision: 2 });
        expect(given.kind).toBe('OUTPUT');
        if (given.kind !== 'OUTPUT') {
          return;
        }
        expect(given.output.sourceRevision.revision).toBe(2);
        expect(given.output.closingRevision.revision).toBe(3);
        expect(given.output.occurrences.map(({ requested }) => requested.amount)).toEqual(['1.5', '1.5']);
        expect(new Set(given.output.occurrences.map(({ occurrenceId }) => occurrenceId)).size).toBe(2);
        // after the retention evaluation (Privacy's decision unavailable) the same output is given and nothing is erased
        const closed = yield* Schema.decodeUnknownEffect(CartDraftSchema)(
          (yield* h.revisionRows(ack.cartRef.resourceId))[2]?.encoded_cart,
        );
        const retention = yield* h.inLifecycle(principalA, (lifecycle) => lifecycle.evaluateRetention(closed));
        expect(retention.erasureClaimed).toBe(false);
        expect(retention.dispositions.some(({ state }) => state === 'MEASURE_ALLOWED')).toBe(false);
        expect(yield* output({ closingRevision: 3, sourceRevision: 2 })).toEqual(given);
        // the closing revision is never taken for the source, a revision that does not follow is not found, a stranger neither
        expect((yield* output({ closingRevision: 3, sourceRevision: 3 })).kind).toBe('NOT_FOUND');
        expect((yield* output({ closingRevision: 1, sourceRevision: 2 })).kind).toBe('NOT_FOUND');
        expect(
          (yield* output(
            { closingRevision: 3, sourceRevision: 2 },
            authorized,
            h.guestScope(`ccc:guest-session:${randomUUID()}`),
          )).kind,
        ).toBe('NOT_FOUND');
        expect(yield* Effect.flip(output({ closingRevision: 3, sourceRevision: 2 }, {}))).toMatchObject({
          code: 'cart_authority_unavailable',
        });
        // the Cart is still CLOSED and nothing was written
        expect((yield* h.revisionRows(ack.cartRef.resourceId)).map(({ status }) => status)).toEqual([
          'OPEN',
          'OPEN',
          'CLOSED',
        ]);
      }),
  );

  suite.effect(
    'opens the receipt of the held revision for the direct-path output, and gives nothing without one (#1993, #1972)',
    () =>
      Effect.gen(function* heldReadOpensReceipt() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const ack = yield* cartWithTwoIdenticalOccurrences(h, scope);
        yield* h.closeCart(principalA, scope, ack.cartRef, ack.revision);
        yield* h.recordFinalSubmission({
          buyer: principalA,
          cartId: ack.cartRef.resourceId,
          closingRevision: 3,
          sourceRevision: 2,
          time: '2026-12-21T10:00:00.000Z',
        });
        // No owner can answer the customer's context in this deployment: only the Cart's own receipt can prove the READ.
        const noOwner = { purchasingContext: { verify: () => Effect.succeed({ status: 'UNAVAILABLE' } as const) } };
        const target = { cartRef: ack.cartRef, closingRevision: 3, sourceRevision: 2 };
        const material = {
          base: { cartRef: ack.cartRef, kind: 'OPEN_CART', revision: 2 },
          change: { kind: 'READ' },
          operation: 'READ',
          scope,
          version: 'cart-change-candidate.v1',
        } as const satisfies CartChangeCandidateMaterial;
        const keyBytes = new Uint8Array(32).fill(5);
        const withKey = ConfigProvider.fromUnknown({
          ONTOS_CART_CANDIDATE_RECEIPT_KEY: Buffer.from(keyBytes).toString('base64'),
        });
        const receiptFor = (readScope: typeof scope, digest: string, contextOf = contextRef) =>
          sealCartCandidateReceipt(
            Redacted.make(keyBytes),
            {
              sellingLegalEntityId: readScope.sellingLegalEntityId,
              storefrontId: readScope.storefrontId,
              tenantId: h.tenantId,
            },
            { answers: { catalog: [], disclosure: 'CONTENT' }, contextRef: contextOf, digest, operation: 'READ' },
          );
        const output = (candidateReceipt?: string) =>
          h
            .inHandoff(principalA, { overrides: noOwner, ports: portsWith(authorized) }, (service) =>
              service.directPathOutput(
                candidateReceipt === undefined ? request(scope) : { ...request(scope), candidateReceipt },
                target,
              ),
            )
            .pipe(Effect.provideService(ConfigProvider.ConfigProvider, withKey));
        expect(yield* output().pipe(Effect.flip)).toMatchObject({ code: 'cart_authority_unavailable' });
        const sealed = yield* receiptFor(scope, yield* candidateDigestOf(material));
        expect((yield* output(sealed.candidateReceipt)).kind).toBe('OUTPUT');
        // A receipt sealed for another revision of the Cart proves nothing about this one.
        const other = yield* receiptFor(
          scope,
          yield* candidateDigestOf({ ...material, base: { ...material.base, revision: 3 } }),
        );
        expect(yield* output(other.candidateReceipt).pipe(Effect.flip)).toMatchObject({
          code: 'cart_authority_unavailable',
        });
      }),
  );

  suite.effect(
    'opens the receipt the edge sealed for the held revision when the Cart is asked to enter Checkout, and refuses a receipt of another revision (#1995, #1972)',
    () =>
      Effect.gen(function* entryOpensReceipt() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const price = { amount: '100' };
        const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'), {
          pricing: scriptedPricing(price),
        });
        // No owner answers the customer's context here: only the receipt the edge sealed for the revision can prove the READ.
        const noOwner = { purchasingContext: { verify: () => Effect.succeed({ status: 'UNAVAILABLE' } as const) } };
        const materialAt = (revision: number) =>
          ({
            base: { cartRef: first.cartRef, kind: 'OPEN_CART', revision },
            change: { kind: 'READ' },
            operation: 'READ',
            scope,
            version: 'cart-change-candidate.v1',
          }) as const satisfies CartChangeCandidateMaterial;
        const keyBytes = new Uint8Array(32).fill(5);
        const withKey = ConfigProvider.fromUnknown({
          ONTOS_CART_CANDIDATE_RECEIPT_KEY: Buffer.from(keyBytes).toString('base64'),
        });
        const receiptAt = (revision: number) =>
          candidateDigestOf(materialAt(revision)).pipe(
            Effect.flatMap((digest) =>
              sealCartCandidateReceipt(
                Redacted.make(keyBytes),
                {
                  sellingLegalEntityId: scope.sellingLegalEntityId,
                  storefrontId: scope.storefrontId,
                  tenantId: h.tenantId,
                },
                { answers: { catalog: [], disclosure: 'CONTENT' }, contextRef, digest, operation: 'READ' },
              ),
            ),
          );
        const enter = (candidateReceipt: string, revision = 1) =>
          h
            .inHandoff(principalA, { overrides: noOwner, ports: portsWith(authorized) }, (service) =>
              service.checkoutEntry({ ...request(scope), candidateReceipt }, revision),
            )
            .pipe(Effect.provideService(ConfigProvider.ConfigProvider, withKey));
        // The receipt opens: whatever else the owners' sealed answers decide, the authority is not what stops the entry.
        const sealed = yield* receiptAt(1);
        expect((yield* enter(sealed.candidateReceipt)).decision).not.toMatchObject({ reason: 'AUTHORITY_UNAVAILABLE' });
        // A receipt sealed for another revision of the Cart proves nothing about this one.
        const other = yield* receiptAt(2);
        expect((yield* enter(other.candidateReceipt)).decision).toMatchObject({
          kind: 'REFUSED',
          reason: 'AUTHORITY_UNAVAILABLE',
        });
        expect((yield* h.revisionRows(first.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
      }),
  );

  suite.effect(
    'gives the Order commitment context only with the producer evidence and never fixes a time (#1996)',
    () =>
      Effect.gen(function* commitment() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const ack = yield* cartWithTwoIdenticalOccurrences(h, scope);
        yield* h.closeCart(principalA, scope, ack.cartRef, ack.revision);
        const context = (ports: Partial<CartHandoffPortSet>, revision = ack.revision) =>
          h.inHandoff(principalA, { ports: portsWith(ports) }, (service) =>
            service.commitmentContext(request(scope), {
              cartRef: ack.cartRef,
              revision,
              submissionRef: 'submission-1',
            }),
          );
        // a Cart with no recorded final submission has no frozen time, so no context at all
        expect((yield* context(authorized)).kind).toBe('NOT_FOUND');
        yield* h.recordFinalSubmission({
          buyer: principalA,
          cartId: ack.cartRef.resourceId,
          closingRevision: 3,
          sourceRevision: 2,
          time: '2026-12-21T10:00:00.000Z',
        });
        // the #1935 producer is not installed: the recipient may be authorized, yet there is no positive context
        const without = yield* context(authorized);
        expect(without).toEqual({
          context: { code: 'COMMITMENT_EVIDENCE_UNAVAILABLE', kind: 'UNAVAILABLE' },
          kind: 'CONTEXT',
        });
        const ready = yield* context({
          ...authorized,
          commitmentEvidence: { issue: () => Effect.succeed({ evidenceRef: 'evidence-1', status: 'ISSUED' }) },
        });
        expect(ready).toMatchObject({
          context: {
            evidenceRef: 'evidence-1',
            kind: 'CONTEXT_READY',
            orderCommitmentTime: '2026-12-21T10:00:00.000Z',
            source: { creates: { commitment: 'NONE', reservation: 'NONE' }, revision: 2 },
            submissionRef: 'submission-1',
          },
        });
        // another revision than the frozen one has no frozen time, and the caller supplies none
        expect((yield* context({ ...authorized }, 1)).kind).toBe('NOT_FOUND');
        expect(yield* Effect.flip(context({}))).toMatchObject({ code: 'cart_authority_unavailable' });
        expect(yield* h.revisionRows(ack.cartRef.resourceId)).toHaveLength(3);
      }),
  );

  suite.effect('keeps the recoverable closed source and a Cart opened after the close apart (#1926)', () =>
    Effect.gen(function* closedSourceBesideNewCart() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1.5'));
      const ack = yield* h.submit(
        principalA,
        scope,
        { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision },
        h.add(variant(2), '1'),
      );
      yield* h.closeCart(principalA, scope, ack.cartRef, ack.revision);
      yield* h.recordFinalSubmission({
        buyer: principalA,
        cartId: ack.cartRef.resourceId,
        closingRevision: 3,
        sourceRevision: 2,
        time: '2026-12-21T10:00:00.000Z',
      });
      // the scope is free again: the customer opens a new Cart before the closed source is recovered
      const fresh = yield* h.submit(principalA, scope, noCart, h.add(variant(3), '7'));
      expect(fresh.cartRef.resourceId).not.toBe(ack.cartRef.resourceId);
      const recovered = yield* h.inHandoff(principalA, { ports: portsWith(authorized) }, (service) =>
        service.directPathOutput(
          { compositionRevision: 'rev-1', contextRef, scope },
          { cartRef: ack.cartRef, closingRevision: 3, sourceRevision: 2 },
        ),
      );
      expect(recovered.kind).toBe('OUTPUT');
      if (recovered.kind !== 'OUTPUT') {
        return;
      }
      expect(recovered.output.occurrences.map(({ requested }) => requested.amount)).toEqual(['1.5', '1']);
      // the Cart opened meanwhile is neither overwritten nor closed by the recovery, and the source stays CLOSED
      expect((yield* h.revisionRows(fresh.cartRef.resourceId)).map(({ status }) => status)).toEqual(['OPEN']);
      expect((yield* h.revisionRows(ack.cartRef.resourceId)).map(({ status }) => status)).toEqual([
        'OPEN',
        'OPEN',
        'CLOSED',
      ]);
      expect(yield* h.read(principalA, scope)).toMatchObject({
        occurrences: [{ requested: { amount: '7' } }],
        state: 'OPEN_CART',
      });
      expect((yield* h.counts).carts).toBe(2);
    }),
  );

  suite.effect(
    'gives Pricing, Availability, Assortment, Quantity and the Checkout handoff the same exact occurrence identities (#1927)',
    () =>
      Effect.gen(function* identitiesAcrossOwners() {
        const h = yield* harness();
        yield* h.initialize;
        const scope = h.principalScope(principalA);
        const base = approvingPorts();
        const asked = { assortment: noCalls(), availability: noCalls(), pricing: noCalls(), quantity: noCalls() };
        const recording: PortOverrides = {
          assortment: {
            decide: (candidate) => {
              asked.assortment.push(candidate.occurrences);
              return base.assortment.decide(candidate);
            },
          },
          availability: {
            assess: (candidate) => {
              asked.availability.push(candidate.occurrences);
              return base.availability.assess(candidate);
            },
          },
          pricing: {
            evaluate: (candidate) => {
              asked.pricing.push(candidate.occurrences);
              return scriptedPricing({ amount: '100' }).evaluate(candidate);
            },
          },
          quantityResolution: {
            resolve: (candidate) => {
              asked.quantity.push(candidate.occurrences);
              return base.quantityResolution.resolve(candidate);
            },
          },
        };
        const first = yield* h.submit(principalA, scope, noCart, h.addIndependent(variant(1), '1.5'), recording);
        const second = yield* h.submit(
          principalA,
          scope,
          { cartRef: first.cartRef, kind: 'OPEN_CART', revision: first.revision },
          h.addIndependent(variant(1), '1.5'),
          recording,
        );
        const stored = (yield* h.revisionRows(second.cartRef.resourceId)).at(-1)?.encoded_cart.entries ?? [];
        const storedIds = stored.map(({ selectionId }) => selectionId);
        expect(storedIds).toHaveLength(2);
        expect(new Set(storedIds).size).toBe(2);
        // every owner of the last change judged the whole candidate by exactly the stored identities, in no position-derived form
        for (const [owner, calls] of Object.entries(asked)) {
          const last = calls.at(-1) ?? [];
          expect(last.map(({ occurrenceId }) => occurrenceId).toSorted(), owner).toEqual(storedIds.toSorted());
          expect(
            last.every(
              ({ requested, selection }) =>
                selection.variantRef.resourceId === variant(1) && requested.amount === '1.5',
            ),
            owner,
          ).toBe(true);
        }
        // the handoff to Delivery and Checkout carries the same identities
        const handed = yield* h.inHandoff(
          principalA,
          {
            overrides: { pricing: scriptedPricing({ amount: '100' }) },
            ports: portsWith(authorized),
          },
          (service) => service.deliveryOfferInput({ compositionRevision: 'rev-1', contextRef, scope }),
        );
        expect(handed.kind).toBe('SOURCE');
        if (handed.kind === 'SOURCE') {
          expect(handed.source.occurrences.map(({ occurrenceId }) => occurrenceId).toSorted()).toEqual(
            storedIds.toSorted(),
          );
        }
      }),
  );
});
