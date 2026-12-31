import { NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { applied, fixture, provided, refused } from '../support/complete-source-products-ledger.fixture.ts';

it.layer(NodeServices.layer)((suite) => {
  suite.effect('pins only the declared original draft and its exact admitted facts, atomically', () =>
    provided(
      Effect.gen(function* validatesResolution() {
        const { active, fresh, identity, pin, read, resumed, setParent, settle } = yield* fixture;
        const { resolved } = resumed.pin;
        const { payload } = resolved.intent;
        const pins = [fresh.pin, resumed.pin];
        yield* refused(pin(pins, identity, crypto.randomUUID()), '42501');
        yield* refused(pin([fresh.pin, { ...resumed.pin, resolved: null }]));
        yield* refused(pin([fresh.pin, { ...resumed.pin, version: 0 }]));
        yield* refused(pin([fresh.pin, { ...resumed.pin, resolved: { ...resolved, ref: fresh.pin.resolved.ref } }]));
        for (const changed of [
          { productRef: fresh.answer.receipt.productRef },
          { variantRef: fresh.pin.resolved.intent.payload.variantRef },
          { unitRef: { ...payload.unitRef, tenantId: crypto.randomUUID() } },
          { expectedVariantRevision: 2 },
          { expectedProductRevision: 2 },
          { name: 'Different' },
          { divisible: true },
          { locale: 'en' },
          { evidenceRefs: [] },
          { reason: 'Unrelated' },
          { sourceProduct: resumed.sourceProduct },
          { sourceProduct: fresh.sourceProduct },
        ]) {
          const intent = { ...resolved.intent, payload: { ...payload, ...changed } };
          yield* refused(pin([fresh.pin, { ...resumed.pin, resolved: { ...resolved, intent } }]));
        }
        yield* setParent(resumed, resumed.draftReceipt);
        yield* refused(pin(pins));
        yield* setParent(resumed, resumed.parentReceipt);
        expect(yield* read(fresh.effectId)).toEqual([
          { call: null, command: null, receipt: null, state: 'attempting' },
        ]);
        yield* refused(settle(fresh.effectId));
        expect(yield* settle(active.effectId)).toEqual(applied);
        expect(yield* pin(pins)).toEqual(applied);
        expect(yield* pin(pins)).toEqual(applied);
        yield* refused(pin(pins, { ...identity, requestHash: 'e'.repeat(64) }));
        expect(yield* read(resumed.effectId)).toEqual([
          { call: identity.ownerCall, command: resolved, receipt: null, state: 'attempting' },
        ]);
      }),
    ),
  );
  suite.effect(
    'keeps lost COMPLETE replies pinned across a partial reclaim and checks each receipt before any settlement',
    () =>
      provided(
        Effect.gen(function* validatesAnswer() {
          const {
            answer,
            claim,
            expire,
            fresh,
            identity,
            jobId,
            pin,
            proof,
            read,
            resumed,
            run,
            settle,
            tenantId,
            token,
          } = yield* fixture;
          const invocationId = crypto.randomUUID();
          const first = { ...fresh.answer, invocationId };
          const second = { ...resumed.answer, invocationId };
          const { receipt } = second;
          expect(yield* pin([fresh.pin, resumed.pin])).toEqual(applied);
          yield* refused(settle(fresh.effectId));
          expect(
            yield* run(sql`select * from symmy_integration.release_symmy_owner_call(
      ${tenantId}::uuid,${jobId}::uuid,${fresh.effectId}::uuid,${token}::uuid,1)`),
          ).toEqual([{ applied: false }]);
          for (const changed of [
            null,
            first.receipt,
            { ...receipt, _tag: 'ReadinessProduct' },
            { ...receipt, changed: false },
            { ...receipt, lifecycle: 'DRAFT' },
            { ...receipt, productRevision: 0 },
            { ...receipt, productRevision: '2' },
            { ...receipt, productRef: { ...receipt.productRef, tenantId: crypto.randomUUID() } },
            { ...receipt, extra: true },
          ]) {
            yield* refused(answer([first, { ...second, receipt: changed }]));
          }
          yield* refused(answer([first], { ...proof, actionKey: 'commerce.catalog.prepare-source-products-bulk' }));
          yield* refused(answer([first], { ...proof, authContextRef: 'other' }));
          yield* refused(answer([first], { ...proof, originalPrincipalId: crypto.randomUUID() }));
          yield* refused(answer([first], { ...proof, requestHash: 'f'.repeat(64) }));
          yield* refused(answer([first], { ...proof, idempotencyKey: crypto.randomUUID() }));
          expect(yield* read(fresh.effectId)).toEqual([
            { call: identity.ownerCall, command: fresh.pin.resolved, receipt: null, state: 'attempting' },
          ]);
          yield* expire(resumed.effectId);
          yield* refused(answer([first, second]));
          const next = crypto.randomUUID();
          expect(yield* claim([resumed.effectId], next)).toEqual([{ mode: 'recover' }]);
          const retry = [{ effectId: resumed.effectId, resolved: null, version: 2 }];
          yield* refused(
            pin(
              retry,
              { ...identity, ownerCall: { ...identity.ownerCall, effectIds: [resumed.effectId] } },
              tenantId,
              next,
            ),
          );
          expect(yield* pin(retry, identity, tenantId, next)).toEqual(applied);
          yield* refused(answer([second]));
          expect(yield* answer([{ ...second, version: 2 }], proof, next)).toEqual(applied);
          expect(yield* read(resumed.effectId)).toEqual([
            { call: identity.ownerCall, command: resumed.pin.resolved, receipt, state: 'settled' },
          ]);
          expect(yield* answer([{ effectId: fresh.effectId, release: true, version: 1 }])).toEqual(applied);
          expect(yield* read(fresh.effectId)).toEqual([
            { call: null, command: fresh.pin.resolved, receipt: null, state: 'indeterminate' },
          ]);
        }),
      ),
  );
});
