import { PreapprovalCartObservationRequestSchema } from '@app/commerce-cart-contracts/preapproval-cart-observation';
import {
  defineDatabaseIdentityEnrollment,
  ReadHandlerNotFound,
  ReadPermissionDenied,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { Layer, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { preapprovalCartObservationService } from '../../src/services/preapproval-cart-observation.service.ts';
import { cartHandoffService } from '../../src/services/cart-handoff.service.ts';
import { cartRepeatService } from '../../src/services/cart-repeat.service.ts';
import { cartTransferService } from '../../src/services/cart-transfer.service.ts';
import { makeCartCustomerChange } from '../../src/services/cart-customer-change.service.ts';
import {
  l1bHarness,
  l1bTestLive,
  legalEntityId,
  noCart,
  principalA,
  principalB,
  variant,
} from '../support/cart-l1b-harness.ts';
import { readyAnswer } from '../support/cart-owner-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * E29 #1929, #1993, #2086, K6: the approved v1 Preapproval Cart observation keeps its meaning with a decimal prospective
 * quantity. The Cart states the exact held request (never the Catalog-prepared quantity), its material hash is stable
 * for one revision and moves with the next, and only the actual buyer, in the exact open revision, can observe it.
 */
const services = {
  customerChange: makeCartCustomerChange,
  handoff: cartHandoffService,
  repeat: cartRepeatService,
  transfer: cartTransferService,
};

const verifiedScope = (tenantId: string, principalId: string): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeSync(TrustedPrincipalContextSchema)({
        authBindingId: '10000000-0000-4000-8000-000000000001',
        authContextRef: 'preapproval-test',
        authMethod: 'session',
        legalEntityId,
        principalId,
        tenantId,
      }),
      correlationId: 'preapproval-test',
    },
    'c'.repeat(64),
  );

const observesDecimalQuantityScenario = Effect.gen(function* observesDecimalQuantity() {
  const h = yield* l1bHarness(services);
  yield* h.initialize;
  const scope = h.principalScope(principalA);
  const first = yield* h.submit(principalA, scope, noCart, h.add(variant(1), '2.537'), {
    catalog: { prepare: ({ amount, selection }) => Effect.succeed(readyAnswer(selection, amount, '2.54')) },
  });
  const observe = (principalId: string, revision: number) =>
    h.database.transaction((transaction) => {
      const operational = verifiedScope(h.tenantId, principalId);
      const request = Schema.decodeUnknownSync(PreapprovalCartObservationRequestSchema)({
        cartRef: first.cartRef,
        revision,
      });
      return installOperationalScope(transaction, operational, defineDatabaseIdentityEnrollment([])).pipe(
        Effect.flatMap((executor) => preapprovalCartObservationService(executor, operational)),
        Effect.flatMap((service) => service.read(request)),
      );
    });
  const one = yield* observe(principalA, 1);
  expect(one.cart.entries.map(({ quantity }) => quantity.amount)).toEqual(['2.537']);
  expect(one.cart.status).toBe('OPEN');
  // The same revision observed again (a recovery after a lost reply) states the same material.
  const again = yield* observe(principalA, 1);
  expect(again.materialHash).toBe(one.materialHash);
  expect(one.materialHash).toMatch(/^[0-9a-f]{64}$/u);
  // Another revision of the Cart is another material, and the old revision is no longer observable.
  const second = yield* h.submit(
    principalA,
    scope,
    { cartRef: first.cartRef, kind: 'OPEN_CART', revision: 1 },
    h.add(variant(2), '1'),
  );
  expect(second.revision).toBe(2);
  expect((yield* observe(principalA, 2)).materialHash).not.toBe(one.materialHash);
  expect(Schema.is(ReadHandlerNotFound)(yield* observe(principalA, 1).pipe(Effect.flip))).toBe(true);
  // Only the actual buyer observes: another Principal is refused, whatever revision it names.
  expect(Schema.is(ReadPermissionDenied)(yield* observe(principalB, 2).pipe(Effect.flip))).toBe(true);
});

it.layer(Layer.merge(l1bTestLive, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'observes the exact held decimal request and keeps one hash per revision (#1929, #1993, K6)',
    () => observesDecimalQuantityScenario,
  );
});
