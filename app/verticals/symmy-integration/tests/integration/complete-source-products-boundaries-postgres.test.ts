import { NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';
import type { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  applied,
  encode,
  fixture,
  ledger,
  product,
  provided,
  refused,
} from '../support/complete-source-products-ledger.fixture.ts';

const catalog = 'commerce.catalog';
const singleCall = (
  { jobId, run, tenantId, token }: Pick<Effect.Success<typeof ledger>, 'run' | 'tenantId' | 'jobId' | 'token'>,
  effectId: string,
) => {
  const claim = sql`${tenantId}::uuid,${jobId}::uuid,${effectId}::uuid,${token}::uuid`;
  return {
    claim: () => run(sql`select mode, version from symmy_integration.claim_symmy_job_effect(${claim},2)`),
    executor: (principalId: string) =>
      run(sql`select * from symmy_integration.record_symmy_owner_executor(${claim},1,${principalId}::uuid)`),
    invocation: (invocationId: string) =>
      run(sql`select * from symmy_integration.record_symmy_owner_invocation(${claim},1,${invocationId}::uuid)`),
    receipt: (receipt: Schema.Json) =>
      run(sql`select * from symmy_integration.record_symmy_owner_receipt(${claim},1,${encode(receipt)}::jsonb)`),
    request: (identity: Schema.Json) =>
      run(sql`select * from symmy_integration.record_symmy_owner_request(${claim},1,${encode(identity)}::jsonb)`),
    resolve: (command: Schema.Json) =>
      run(sql`select * from symmy_integration.record_symmy_resolved_effect(${claim},1,${encode(command)}::jsonb)`),
    settle: (outcome: Schema.Json) =>
      run(sql`select * from symmy_integration.settle_symmy_job_effect(${claim},1,${encode(outcome)}::jsonb)`),
  };
};

it.layer(NodeServices.layer)((suite) => {
  suite.effect('never pins or reports success on a RETIRED product but records its conflict', () =>
    provided(
      Effect.gen(function* retiredProduct() {
        const context = yield* fixture;
        const { identity, pin, read, result, resumed, setParent } = context;
        const { effectId } = resumed;
        const owner = singleCall(context, effectId);
        // Keep even the draft revisions and original text: the lifecycle alone must veto activation.
        yield* setParent(resumed, { ...resumed.parentReceipt, lifecycle: 'RETIRED' });
        yield* refused(
          pin([resumed.pin], { ...identity, ownerCall: { ...identity.ownerCall, effectIds: [effectId] } }),
        );
        const outcome = { effectId, owner: catalog };
        yield* refused(owner.settle({ ...outcome, status: 'accepted_change' }));
        yield* refused(owner.settle({ ...outcome, status: 'accepted_no_change' }));
        yield* refused(owner.settle({ ...outcome, originalStatus: 'accepted_change', status: 'duplicate' }));
        expect(yield* read(effectId)).toEqual([{ call: null, command: null, receipt: null, state: 'attempting' }]);
        const conflict = { ...outcome, status: 'conflict' };
        expect(yield* owner.settle(conflict)).toEqual(applied);
        expect(yield* result(effectId)).toEqual([
          { hash: null, invocation: null, outcome: conflict, receipt: null, state: 'settled' },
        ]);
      }),
    ),
  );

  suite.effect('refuses single-call pins and refuses a receipt or invocation on a negative COMPLETE answer', () =>
    provided(
      Effect.gen(function* refusedOwnerEvidence() {
        const context = yield* fixture;
        const { answer, fresh, identity, pin, result, resumed } = context;
        const single = singleCall(context, fresh.effectId);
        expect(yield* single.resolve(fresh.pin.resolved)).toEqual(applied);
        expect(yield* single.executor(identity.executorPrincipalId)).toEqual(applied);
        const { authContextRef, requestHash } = identity;
        expect(yield* single.request({ authContextRef, requestHash })).toEqual([{ applied: false }]);
        expect(yield* single.request(identity)).toEqual([{ applied: false }]);
        expect(yield* result(fresh.effectId)).toEqual([
          { hash: null, invocation: null, outcome: null, receipt: null, state: 'attempting' },
        ]);
        expect(yield* pin([fresh.pin, resumed.pin])).toEqual(applied);
        const invocationId = crypto.randomUUID();
        const first = {
          ...fresh.answer,
          invocationId,
          outcome: { ...fresh.answer.outcome, status: 'accepted_no_change' },
          receipt: { ...fresh.answer.receipt, changed: false },
        };
        const outcome = { effectId: resumed.effectId, owner: catalog, status: 'conflict' };
        const refusal = { effectId: resumed.effectId, outcome, release: false, version: 1 };
        yield* refused(answer([first, { ...refusal, receipt: resumed.answer.receipt }]));
        yield* refused(answer([first, { ...refusal, invocationId }]));
        yield* refused(
          answer([
            first,
            { ...refusal, outcome: { ...outcome, originalStatus: 'accepted_change', status: 'duplicate' } },
          ]),
        );
        for (const { effectId } of [fresh, resumed]) {
          expect(yield* result(effectId)).toEqual([
            { hash: requestHash, invocation: null, outcome: null, receipt: null, state: 'attempting' },
          ]);
        }
        expect(yield* answer([first, refusal])).toEqual(applied);
        expect(yield* result(fresh.effectId)).toEqual([
          {
            hash: requestHash,
            invocation: invocationId,
            outcome: first.outcome,
            receipt: first.receipt,
            state: 'settled',
          },
        ]);
        expect(yield* result(resumed.effectId)).toEqual([
          { hash: requestHash, invocation: null, outcome, receipt: null, state: 'settled' },
        ]);
      }),
    ),
  );

  suite.effect('resumes a six-step job with its original ProductCreated receipt and individual AXES call', () =>
    provided(
      Effect.gen(function* legacyJob() {
        const context = yield* ledger;
        const { read, routeId, seed, tenantId } = context;
        const { complete, create, createId, draftReceipt, invocationId, item, sourceProduct } = product(
          tenantId,
          routeId,
          0,
          'new',
        );
        // Freeze the old persisted operation identities, independent of the current admission planner.
        const steps = [
          ['AXES', 'govern-variant-axes'],
          ['CONFIRM', 'confirm-variant-combination'],
          ['NAME', 'set-product-localized-facts'],
          ['ACTIVATE', 'update-product'],
          ['UNIT', 'set-product-unit-target-divisibility'],
          ['UNTYPED', 'decide-product-type-unnecessary'],
        ] as const;
        const readiness = steps.map(([step, action], position) => ({
          ...complete,
          dependsOn: [
            complete.intent.parent,
            ...steps
              .slice(0, position)
              .map(([previous]) => ({ effectKey: `readiness-${previous.toLowerCase()}`, itemKey: item.itemKey })),
          ],
          effectKey: `readiness-${step.toLowerCase()}`,
          intent: { ...complete.intent, request: { ...complete.intent.request, step } },
          ref: {
            ...complete.ref,
            effectId: crypto.randomUUID(),
            operation: { entrypointKey: `${catalog}.${action}`, moduleId: catalog, schemaVersion: '1' },
          },
        }));
        yield* seed([{ ...item, effects: [create, ...readiness] }]);
        const executor = crypto.randomUUID();
        const identity = {
          authContextRef: 'job:integration.symmy.execute-symmy-job:run:legacy',
          requestHash: 'd'.repeat(64),
        };
        const parent = singleCall(context, createId);
        expect(yield* parent.claim()).toEqual([{ mode: 'execute', version: 1 }]);
        expect(yield* parent.executor(executor)).toEqual(applied);
        expect(yield* parent.request(identity)).toEqual(applied);
        expect(yield* parent.invocation(invocationId)).toEqual(applied);
        for (const creation of [
          { name: '' },
          { name: 3 },
          { description: 'x'.repeat(4001) },
          { name: 'original', variantId: crypto.randomUUID() },
        ]) {
          yield* refused(parent.receipt({ ...draftReceipt, creation }));
        }
        expect(yield* parent.receipt(draftReceipt)).toEqual(applied);
        expect(yield* parent.receipt(draftReceipt)).toEqual(applied);
        expect(yield* parent.settle({ effectId: createId, owner: catalog, status: 'accepted_change' })).toEqual(
          applied,
        );
        expect(yield* parent.claim()).toEqual([{ mode: 'settled', version: 2 }]);
        expect(yield* read(createId)).toEqual([{ call: null, command: null, receipt: draftReceipt, state: 'settled' }]);
        const [axes] = readiness;
        if (axes === undefined) {
          throw new Error('Legacy job must start with AXES');
        }
        const { productRef } = draftReceipt;
        const { reason } = sourceProduct;
        const command = {
          ...axes,
          intent: {
            _tag: 'CatalogReadinessAxes',
            payload: {
              axes: [],
              classification: { evidenceRefs: axes.intent.request.evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
              expectedAxisRevision: 0,
              productRef,
              reason,
              sourceProduct,
            },
          },
          ref: { ...axes.ref, originalTarget: productRef },
        };
        const axis = singleCall(context, axes.ref.effectId);
        expect(yield* axis.claim()).toEqual([{ mode: 'execute', version: 1 }]);
        expect(yield* axis.resolve(command)).toEqual(applied);
        expect(yield* axis.executor(executor)).toEqual(applied);
        expect(yield* axis.request({ ...identity, requestHash: 'e'.repeat(64) })).toEqual(applied);
        expect(yield* axis.invocation(crypto.randomUUID())).toEqual(applied);
        const receipt = { _tag: 'ReadinessAxes', axisRevision: 1 };
        expect(yield* axis.receipt(receipt)).toEqual(applied);
        expect(yield* axis.settle({ effectId: axes.ref.effectId, owner: catalog, status: 'accepted_change' })).toEqual(
          applied,
        );
        expect(yield* read(axes.ref.effectId)).toEqual([{ call: null, command, receipt, state: 'settled' }]);
      }),
    ),
  );

  suite.effect('erases original draft text only after approval and settlement, retaining the native receipt', () =>
    provided(
      Effect.gen(function* eraseCreationText() {
        const context = yield* ledger;
        const { purge, read, result, routeId, seed, tenantId } = context;
        const { createId, draftReceipt, effectId, invocationId, item, pin } = product(tenantId, routeId, 0, 'resumed');
        yield* seed([item]);
        const parent = singleCall(context, createId);
        const hash = 'f'.repeat(64);
        const creation = { description: 'Original description', name: 'Original name' };
        const receipt = { ...draftReceipt, creation };
        const outcome = { effectId: createId, originalStatus: 'accepted_change', owner: catalog, status: 'duplicate' };
        expect(yield* parent.claim()).toEqual([{ mode: 'execute', version: 1 }]);
        expect(yield* parent.executor(crypto.randomUUID())).toEqual(applied);
        expect(
          yield* parent.request({
            authContextRef: 'job:integration.symmy.execute-symmy-job:run:draft',
            requestHash: hash,
          }),
        ).toEqual(applied);
        expect(yield* parent.invocation(invocationId)).toEqual(applied);
        expect(yield* parent.receipt(receipt)).toEqual(applied);
        expect(yield* parent.settle(outcome)).toEqual(applied);
        const completion = singleCall(context, effectId);
        const { intent } = pin.resolved;
        const payload = { ...intent.payload, sourceProduct: { ...intent.payload.sourceProduct, ...creation } };
        expect(yield* completion.claim()).toEqual([{ mode: 'execute', version: 1 }]);
        expect(yield* completion.resolve({ ...pin.resolved, intent: { ...intent, payload } })).toEqual(applied);
        const evidence = { hash, invocation: invocationId, outcome, state: 'settled' };
        expect(yield* purge('CURRENT_APPROVED')).toEqual([{ status: 'BLOCKED' }]);
        expect(yield* result(createId)).toEqual([{ ...evidence, receipt }]);
        expect(yield* completion.settle({ effectId, owner: catalog, status: 'conflict' })).toEqual(applied);
        expect(yield* purge('DENIED')).toEqual([{ status: 'BLOCKED' }]);
        expect(yield* result(createId)).toEqual([{ ...evidence, receipt }]);
        expect(yield* purge('CURRENT_APPROVED')).toEqual([{ status: 'PURGED' }]);
        expect(yield* purge('CURRENT_APPROVED')).toEqual([{ status: 'ALREADY_PURGED' }]);
        expect(yield* result(createId)).toEqual([{ ...evidence, receipt: draftReceipt }]);
        const [erased] = yield* read(effectId);
        expect(erased).toMatchObject({ command: { effectKey: `erased.${effectId}` }, receipt: null, state: 'settled' });
        expect(erased).not.toHaveProperty('command.intent');
      }),
    ),
  );

  suite.effect('keeps the seven ledger routines runtime-only and the internal outcome validator private', () =>
    provided(
      Effect.gen(function* checkGrants() {
        const { run } = yield* ledger;
        expect(
          yield* run(sql`with routines as (
        select routine.* from pg_catalog.pg_proc routine
        where routine.pronamespace='symmy_integration'::regnamespace and routine.proname in (
          'record_symmy_resolved_effect','record_symmy_owner_receipt','pin_symmy_owner_call','answer_symmy_owner_call',
          'record_symmy_owner_request','release_symmy_owner_call','settle_symmy_job_effect','checked_symmy_outcome')
      ) select count(distinct proname)::integer as names, count(*)::integer as signatures,
        bool_and(has_function_privilege('ontos_runtime',oid,'EXECUTE')=(proname<>'checked_symmy_outcome')) as runtime,
        bool_and(prosecdef=(proname<>'checked_symmy_outcome')) as definer,
        not exists(select 1 from routines r cross join lateral aclexplode(coalesce(r.proacl,acldefault('f',r.proowner))) a
          where a.grantee=0 and a.privilege_type='EXECUTE') as exposed_to_none,
        has_table_privilege('ontos_runtime','symmy_integration.job_effects','UPDATE,DELETE') as raw_write
        from routines`),
        ).toEqual([{ definer: true, exposed_to_none: true, names: 8, raw_write: false, runtime: true, signatures: 8 }]);
      }),
    ),
  );
});
