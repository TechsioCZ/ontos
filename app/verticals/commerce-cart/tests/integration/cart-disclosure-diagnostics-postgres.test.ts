import { randomUUID } from 'node:crypto';

import { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import { CartDiagnosticRecordSchema, countDistinctEffects } from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import type { CartDiagnosticRecord } from '@app/commerce-cart-contracts/domain/cart-diagnostics';
import { Layer, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { contextRef, l1bHarness, l1bTestLive, noCart, principalA, variant } from '../support/cart-l1b-harness.ts';
import type { PortOverrides } from '../support/cart-owner-fixtures.ts';
import { answered, verdict } from '../support/cart-owner-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1979 and #1980 (Cart part) against a real PostgreSQL: what a response may show of a Cart follows the right the
 * purchasing context proved, and the diagnostic of an operation tells an accepted change, a replay, a conflict, a
 * rejection and an effect that cannot be confirmed apart without carrying any content.
 */

const harness = () =>
  l1bHarness({
    customerChange: makeCartCustomerChange,
    handoff: cartHandoffService,
    repeat: cartRepeatService,
    transfer: cartTransferService,
  });

const verdictsOfFailure = (failure: { readonly _tag: string }) =>
  Schema.is(CartChangeRejected)(failure) ? failure.verdicts : [];

const refusingAssortment: PortOverrides = {
  assortment: {
    decide: (request) =>
      Effect.succeed(
        answered(
          request.occurrences.map(({ occurrenceId }) =>
            verdict('ASSORTMENT', occurrenceId, 'REJECTED', 'NOT_PURCHASABLE'),
          ),
        ),
      ),
  },
};

const withRight = (disclosureOf: 'ACKNOWLEDGEMENT_ONLY' | 'CONTENT'): PortOverrides => ({
  ...refusingAssortment,
  purchasingContext: { verify: () => Effect.succeed({ disclosure: disclosureOf, status: 'VERIFIED' }) },
});

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect('shows an owner verdict the occurrence it names only to a caller who may read the Cart (#1979)', () =>
    Effect.gen(function* disclosure() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const refused = (disclosureOf: 'ACKNOWLEDGEMENT_ONLY' | 'CONTENT') =>
        Effect.flip(h.submit(principalA, scope, noCart, h.add(variant(1), '1'), withRight(disclosureOf)));
      const reader = yield* refused('CONTENT');
      const writerOnly = yield* refused('ACKNOWLEDGEMENT_ONLY');
      expect(verdictsOfFailure(reader).some((entry) => entry.occurrenceId !== undefined)).toBe(true);
      expect(verdictsOfFailure(writerOnly).map(({ outcome, owner }) => [owner, outcome])).toEqual(
        verdictsOfFailure(reader).map(({ outcome, owner }) => [owner, outcome]),
      );
      expect(verdictsOfFailure(writerOnly).every((entry) => entry.occurrenceId === undefined)).toBe(true);
      // nothing was written for either
      expect((yield* h.counts).carts).toBe(0);
    }),
  );

  suite.effect('records one diagnostic per operation that tells the outcomes apart and leaks no content (#1980)', () =>
    Effect.gen(function* diagnostics() {
      const h = yield* harness();
      yield* h.initialize;
      const scope = h.principalScope(principalA);
      const records: CartDiagnosticRecord[] = [];
      const sink = (record: CartDiagnosticRecord) =>
        Effect.sync(() => {
          records.push(record);
        });
      const invocation = randomUUID();
      const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'), {}, invocation, sink);
      // the same effect again (a lost response): a replay with the same identity, not a second change
      yield* h.submit(principalA, scope, noCart, h.add(variant(1), '1'), {}, invocation, sink);
      const base = { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 } as const;
      // a deliberate second addition is a second effect
      yield* h.submit(principalA, scope, base, h.add(variant(2), '1'), {}, randomUUID(), sink);
      // a stale revision conflicts without a new revision; an owner refusal is a rejection; an outage is unconfirmed
      yield* Effect.flip(h.submit(principalA, scope, base, h.add(variant(3), '1'), {}, randomUUID(), sink));
      const live = { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 2 } as const;
      yield* Effect.flip(
        h.submit(principalA, scope, live, h.add(variant(3), '1'), refusingAssortment, randomUUID(), sink),
      );
      yield* Effect.flip(
        h.submit(
          principalA,
          scope,
          live,
          h.add(variant(3), '1'),
          { pricing: { evaluate: () => Effect.succeed({ status: 'UNAVAILABLE' }) } },
          randomUUID(),
          sink,
        ),
      );
      expect(records.map(({ classification }) => classification)).toEqual([
        'ACCEPTED',
        'REPLAY',
        'ACCEPTED',
        'CONFLICT',
        'REJECTED',
        'UNCONFIRMED',
      ]);
      expect(records.every((record) => Schema.is(CartDiagnosticRecordSchema)(record))).toBe(true);
      // two requests with one effect identity are one effect; the two intentional additions are two
      expect(countDistinctEffects(records)).toBe(2);
      expect(records[3]).not.toHaveProperty('resultingRevision');
      expect(records[3]).toMatchObject({ expectedRevision: 1, reason: 'REVISION_CONFLICT' });
      expect(records[4]).toMatchObject({ owner: 'ASSORTMENT', reason: 'OWNER_REJECTED' });
      expect(records[5]).toMatchObject({ owner: 'PRICING', reason: 'OWNER_UNAVAILABLE' });
      // no token, context reference, session, selection or quantity is anywhere in the evidence
      const text = JSON.stringify(records);
      expect(text).not.toContain(contextRef);
      expect(text).not.toMatch(/ccc:|session|token|selection|productRef|amount/iu);
    }),
  );
});
