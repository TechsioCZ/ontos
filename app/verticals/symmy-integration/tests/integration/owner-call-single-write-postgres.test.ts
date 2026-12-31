import { NodeServices } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Effect, Result } from 'effect';
import type { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  applied,
  encode,
  ledger,
  product,
  provided,
  refused,
} from '../support/complete-source-products-ledger.fixture.ts';

const catalog = 'commerce.catalog';
const inventory = 'commerce.inventory';
const pricing = 'commerce.pricing';
type Ledger = Effect.Success<typeof ledger>;

/** What a new product with four prices and a SKU has the import write, as planned and as resolved to a command. */
const newProduct = (tenantId: string, routeId: string, index: number) => {
  const { complete, create, createId, draftReceipt, item } = product(tenantId, routeId, index, 'new');
  const { initialVariantRef: variantRef, productRef } = draftReceipt;
  const { parent, request } = complete.intent;
  const resource = (moduleId: string, kind: string) => ({
    moduleId,
    resourceId: crypto.randomUUID(),
    resourceType: `${moduleId}.${kind}`,
    tenantId,
  });
  const step = (
    effectKey: string,
    [moduleId, action]: readonly [string, string],
    requested: Record<string, Schema.Json>,
    intent: Record<string, Schema.Json>,
    originalTarget: typeof productRef,
    receipt: Record<string, Schema.Json> | null = null,
  ) => {
    const effectId = crypto.randomUUID();
    const planned = {
      ...complete,
      effectKey,
      intent: { _tag: 'CatalogProductDependentEffect', parent, request: requested },
      ref: {
        ...complete.ref,
        effectId,
        operation: { entrypointKey: `${moduleId}.${action}`, moduleId, schemaVersion: '1' },
      },
    };
    const command = { ...planned, intent, ref: { ...planned.ref, originalTarget } };
    return { command, effectId, owner: moduleId, planned, receipt };
  };
  const readiness = (name: string, action: string, tag: string, receipt: Record<string, Schema.Json> | null = null) =>
    step(
      `readiness-${name.toLowerCase()}`,
      [catalog, action],
      { ...request, step: name },
      { _tag: tag, payload: { productRef } },
      productRef,
      receipt,
    );
  const policyRef = resource(inventory, 'source-provisioning-policy');
  const policy = {
    locations: [
      { locationKey: 'a', stockLocationRef: resource(inventory, 'stock-location') },
      { locationKey: 'b', stockLocationRef: resource(inventory, 'stock-location') },
    ],
    namespace: 'fixture',
    unitRef: request.unitRef,
  };
  const source = { ...policy, policyRef };
  const itemKey = `stock-${index}`;
  const sku = { code: `SKU-${index}`, reason: 'Symmy product import' };
  const assignment = {
    ...sku,
    expectedRevision: 0,
    target: { kind: 'VARIANT', tenantId, variantId: variantRef.resourceId },
  };
  // The order of the locations is not part of the policy.
  const provisioning = {
    expectedPolicy: { ...policy, locations: policy.locations.toReversed() },
    itemKey,
    policyRef,
  };
  const steps = {
    activate: readiness('ACTIVATE', 'update-product', 'CatalogUpdateProduct', {
      _tag: 'ReadinessProduct',
      productRevision: 2,
    }),
    axes: readiness('AXES', 'govern-variant-axes', 'CatalogReadinessAxes', { _tag: 'ReadinessAxes', axisRevision: 1 }),
    confirm: readiness('CONFIRM', 'confirm-variant-combination', 'CatalogReadinessConfirm', {
      _tag: 'ReadinessVariant',
      variantRevision: 2,
    }),
    create: { command: null, effectId: createId, owner: catalog, planned: create, receipt: draftReceipt },
    name: readiness('NAME', 'set-product-localized-facts', 'CatalogReadinessName'),
    provision: step(
      'inventory-provision-0',
      [inventory, 'provision-source-stock-item'],
      { _tag: 'ProvisionSourceStockItem', itemKey, source },
      {
        _tag: 'InventoryProvision',
        payload: provisioning,
        source,
      },
      policyRef,
    ),
    sku: step(
      'variant-sku',
      [catalog, 'assign-sku'],
      { _tag: 'AssignVariantSku', payload: sku },
      {
        _tag: 'CatalogAssignVariantSku',
        payload: assignment,
      },
      variantRef,
    ),
    unit: readiness('UNIT', 'set-product-unit-target-divisibility', 'CatalogReadinessUnit'),
    untyped: readiness('UNTYPED', 'decide-product-type-unnecessary', 'CatalogReadinessUntyped'),
  };
  const prices = ['25', '20', '19', '18'].map((amount, position) =>
    step(
      `price-${position}`,
      [pricing, 'define-price'],
      { _tag: 'DefinePrice', payload: { amount } },
      { _tag: 'PriceDefine', payload: { amount, productRef } },
      resource(pricing, 'price'),
    ),
  );
  const planned = [...Object.values(steps), ...prices].map((each) => each.planned);
  return { assignment, item: { ...item, effects: planned }, prices, provisioning, ...steps };
};
type Step = ReturnType<typeof newProduct>['axes'] | ReturnType<typeof newProduct>['create'];

/** One owner call of several effects: its claim, its pins and its answers, as the worker states them. */
const ownerCall = ({ jobId, tenantId }: Ledger, steps: readonly Step[]) => {
  const identity = {
    authContextRef: 'job:integration.symmy.execute-symmy-job:run:single-write',
    executorPrincipalId: crypto.randomUUID(),
    ownerCall: { effectIds: steps.map(({ effectId }) => effectId), idempotencyKey: crypto.randomUUID() },
    requestHash: 'a'.repeat(64),
  };
  const proof = {
    authContextRef: identity.authContextRef,
    idempotencyKey: identity.ownerCall.idempotencyKey,
    originalPrincipalId: identity.executorPrincipalId,
    requestHash: identity.requestHash,
  };
  const members = `{${identity.ownerCall.effectIds.join(',')}}`;
  const claim = (token: string) =>
    sql`select mode from symmy_integration.claim_symmy_owner_call(${tenantId}::uuid,${jobId}::uuid,
      ${members}::uuid[],${token}::uuid,2)`;
  const pin = (token: string, pins: Schema.Json) =>
    sql`select * from symmy_integration.pin_symmy_owner_call(${tenantId}::uuid,${jobId}::uuid,${token}::uuid,
      ${encode(identity)}::jsonb,${encode(pins)}::jsonb)`;
  const answer = (token: string, answers: Schema.Json) =>
    sql`select * from symmy_integration.answer_symmy_owner_call(${tenantId}::uuid,${jobId}::uuid,${token}::uuid,
      ${encode(proof)}::jsonb,${encode(answers)}::jsonb)`;
  return { answer, claim, identity, pin };
};
const pinOf = ({ command, effectId }: Step, version = 1) => ({ effectId, resolved: command, version });
const answerOf = (
  { effectId, owner, receipt }: Step,
  invocationId: string,
  status = 'accepted_change',
  version = 1,
) => ({
  effectId,
  invocationId,
  outcome: { effectId, owner, status },
  receipt,
  release: false,
  version,
});
/** The canonical routines of one effect, which the owner calls have to agree with. */
const canonical = ({ jobId, run, tenantId, token }: Ledger, effectId: string) => {
  const held = sql`${tenantId}::uuid,${jobId}::uuid,${effectId}::uuid,${token}::uuid,1`;
  return {
    receipt: (receipt: Schema.Json) =>
      run(sql`select * from symmy_integration.record_symmy_owner_receipt(${held},${encode(receipt)}::jsonb)`),
    resolve: (command: Schema.Json) =>
      run(sql`select * from symmy_integration.record_symmy_resolved_effect(${held},${encode(command)}::jsonb)`),
  };
};

it.layer(NodeServices.layer)((suite) => {
  suite.effect('writes every effect of a new product three times: claimed, pinned and answered', () =>
    provided(
      Effect.gen(function* accountsForWrites() {
        const context = yield* ledger;
        const { read, result, routeId, seed, tenantId } = context;
        const products = [0, 1].map((index) => newProduct(tenantId, routeId, index));
        yield* seed(products.map(({ item }) => item));
        const invocationId = crypto.randomUUID();
        let writes = 0;
        for (const steps of [
          products.map(({ create }) => create),
          products.map(({ axes }) => axes),
          products.map(({ confirm }) => confirm),
          products.map(({ name }) => name),
          products.map(({ activate }) => activate),
          products.map(({ unit }) => unit),
          products.map(({ untyped }) => untyped),
          products.map(({ provision }) => provision),
          products.flatMap(({ prices }) => prices),
        ]) {
          const token = crypto.randomUUID();
          const call = ownerCall(context, steps);
          const claimed = yield* context.counted(call.claim(token));
          const pinned = yield* context.counted(
            call.pin(
              token,
              steps.map((step) => pinOf(step)),
            ),
          );
          const answered = yield* context.counted(
            call.answer(
              token,
              steps.map((step) => answerOf(step, invocationId)),
            ),
          );
          expect(pinned.rows).toEqual(applied);
          expect(answered.rows).toEqual(applied);
          expect([claimed.writes, pinned.writes, answered.writes]).toEqual(
            Array.from({ length: 3 }, () => steps.length),
          );
          writes += claimed.writes + pinned.writes + answered.writes;
          for (const { command, effectId, owner, receipt } of steps) {
            expect(yield* read(effectId)).toEqual([
              { call: call.identity.ownerCall, command, receipt, state: 'settled' },
            ]);
            expect(yield* result(effectId)).toEqual([
              {
                hash: call.identity.requestHash,
                invocation: invocationId,
                outcome: { effectId, owner, status: 'accepted_change' },
                receipt,
                state: 'settled',
              },
            ]);
          }
        }
        // Per product of twelve effects. Before: 51, eleven commands and four receipts being written on their own.
        expect(writes / products.length).toBe(36);
      }),
    ),
  );

  suite.effect('keeps the stored command and one receipt through a mixed answer, a retry and a lost reply', () =>
    provided(
      Effect.gen(function* mixedRetries() {
        const context = yield* ledger;
        const { expire, read, result, routeId, run, seed, tenantId } = context;
        const products = [0, 1, 2, 3].map((index) => newProduct(tenantId, routeId, index));
        yield* seed(products.map(({ item }) => item));
        const steps = products.map(({ axes }) => axes);
        const [changed, unchanged, retried, denied] = steps;
        if (changed === undefined || unchanged === undefined || retried === undefined || denied === undefined) {
          throw new Error('Four products have four first steps');
        }
        const token = crypto.randomUUID();
        const invocationId = crypto.randomUUID();
        const call = ownerCall(context, steps);
        yield* run(call.claim(token));
        const pins = steps.map(({ command, effectId }) => ({ effectId, resolved: command, version: 1 }));
        expect(yield* run(call.pin(token, pins))).toEqual(applied);
        // A pin repeated under its claim, with or without the commands, leaves what is stored.
        expect(yield* context.counted(call.pin(token, pins))).toEqual({ rows: applied, writes: 4 });
        yield* refused(
          run(
            call.pin(
              token,
              pins.map((each) => ({
                ...each,
                resolved: { ...each.resolved, intent: { _tag: 'CatalogReadinessAxes' } },
              })),
            ),
          ),
        );
        const refusal = { effectId: denied.effectId, owner: catalog, status: 'denied' };
        const answers = [
          answerOf(changed, invocationId),
          answerOf(unchanged, invocationId, 'accepted_no_change'),
          { effectId: retried.effectId, release: true, version: 1 },
          { effectId: denied.effectId, outcome: refusal, receipt: null, release: false, version: 1 },
        ];
        // Two deliveries of one reply: the row locks let one of them store it, whole.
        const race = yield* Effect.all(
          [Effect.result(run(call.answer(token, answers))), Effect.result(run(call.answer(token, answers)))],
          { concurrency: 2 },
        );
        expect(race.filter(Result.isSuccess)).toHaveLength(1);
        const evidence = { hash: call.identity.requestHash, state: 'settled' };
        for (const [step, status] of [
          [changed, 'accepted_change'],
          [unchanged, 'accepted_no_change'],
        ] as const) {
          expect(yield* result(step.effectId)).toEqual([
            {
              ...evidence,
              invocation: invocationId,
              outcome: { effectId: step.effectId, owner: catalog, status },
              receipt: step.receipt,
            },
          ]);
        }
        expect(yield* result(denied.effectId)).toEqual([
          { ...evidence, invocation: null, outcome: refusal, receipt: null },
        ]);
        expect(yield* read(retried.effectId)).toEqual([
          { call: null, command: retried.command, receipt: null, state: 'indeterminate' },
        ]);

        // Sent again in a call of its own. Its command is stored: stating it once more must match it and writes nothing.
        const again = ownerCall(context, [retried]);
        const second = crypto.randomUUID();
        expect(yield* run(again.claim(second))).toEqual([{ mode: 'recover' }]);
        expect(yield* context.counted(again.pin(second, [pinOf(retried, 3)]))).toEqual({ rows: applied, writes: 1 });
        // The reply is lost and the lease ends: the next claim pins the same call without the command.
        yield* expire(retried.effectId);
        yield* refused(run(again.answer(second, [answerOf(retried, invocationId, 'accepted_change', 3)])));
        const third = crypto.randomUUID();
        expect(yield* run(again.claim(third))).toEqual([{ mode: 'recover' }]);
        expect(
          yield* context.counted(again.pin(third, [{ effectId: retried.effectId, resolved: null, version: 4 }])),
        ).toEqual({ rows: applied, writes: 1 });
        yield* refused(run(again.answer(second, [answerOf(retried, invocationId, 'accepted_change', 3)])));
        const recovered = [answerOf(retried, invocationId, 'accepted_no_change', 4)];
        expect(yield* context.counted(again.answer(third, recovered))).toEqual({ rows: applied, writes: 1 });
        yield* refused(run(again.answer(third, recovered)));
        expect(yield* read(retried.effectId)).toEqual([
          { call: again.identity.ownerCall, command: retried.command, receipt: retried.receipt, state: 'settled' },
        ]);
      }),
    ),
  );

  suite.effect(
    'refuses and accepts the same commands as the canonical validator, and stores none of a refused pin',
    () =>
      provided(
        Effect.gen(function* sameCommands() {
          const context = yield* ledger;
          const { expire, read, routeId, run, seed, tenantId, token } = context;
          const [subject, twin, third] = [
            newProduct(tenantId, routeId, 0),
            newProduct(tenantId, routeId, 1),
            newProduct(tenantId, routeId, 2),
          ];
          yield* seed([subject.item, twin.item, third.item]);
          const kinds = ({ activate, axes, confirm, name, prices, provision, sku, unit, untyped }: typeof subject) => [
            activate,
            axes,
            confirm,
            name,
            provision,
            sku,
            unit,
            untyped,
            ...prices.slice(0, 1),
          ];
          const twins = kinds(twin);
          for (const [index, step] of kinds(subject).entries()) {
            const other = twins[index];
            if (other === undefined) {
              throw new Error('Both products have the same steps');
            }
            const { command } = step;
            const { intent, ref } = command;
            const target = ref.originalTarget;
            const call = ownerCall(context, [step, other]);
            yield* run(call.claim(token));
            yield* Effect.forEach(
              [
                { ...command, effectKey: 'another' },
                { ...command, intent: 'text' },
                { ...command, intent: { ...intent, _tag: 'CatalogRetireGtin' } },
                { ...command, intent: { ...intent, _tag: null } },
                { ...command, ref: { ...ref, effectId: other.effectId } },
                { ...command, ref: { ...ref, routeRevision: 'r2' } },
                { ...command, ref: { ...ref, originalTarget: { ...target, moduleId: 'party.registry' } } },
                { ...command, ref: { ...ref, originalTarget: { ...target, tenantId: crypto.randomUUID() } } },
              ],
              (changed) =>
                refused(canonical(context, step.effectId).resolve(changed)).pipe(
                  Effect.andThen(
                    refused(
                      run(
                        call.pin(
                          token,
                          [pinOf(step), pinOf(other)].map((pin) =>
                            pin.effectId === step.effectId ? { ...pin, resolved: changed } : pin,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              { concurrency: 1, discard: true },
            );
            for (const { effectId } of [step, other]) {
              expect(yield* read(effectId)).toEqual([
                { call: null, command: null, receipt: null, state: 'attempting' },
              ]);
            }
            // The one stored by the canonical routine, the other by its pin: the same evidence, and no second version of it.
            expect(yield* canonical(context, other.effectId).resolve(other.command)).toEqual(applied);
            expect(yield* run(call.pin(token, [pinOf(step), pinOf(other)]))).toEqual(applied);
            for (const each of [step, other]) {
              expect(yield* read(each.effectId)).toEqual([
                { call: call.identity.ownerCall, command: each.command, receipt: null, state: 'attempting' },
              ]);
            }
          }

          // What only one kind promises: the admitted policy of a stock item and the exact code and Variant of a SKU.
          const { provision, sku } = third;
          const provisioned = provision.command.intent;
          const assigned = sku.command.intent;
          for (const { intents, step } of [
            {
              intents: [
                { ...provisioned, source: subject.item.itemKey },
                { ...provisioned, payload: { ...third.provisioning, itemKey: 'other' } },
                { ...provisioned, payload: { ...third.provisioning, policyRef: third.create.receipt.productRef } },
                {
                  ...provisioned,
                  payload: {
                    ...third.provisioning,
                    expectedPolicy: { ...third.provisioning.expectedPolicy, namespace: 'other' },
                  },
                },
                {
                  ...provisioned,
                  payload: {
                    ...third.provisioning,
                    expectedPolicy: { ...third.provisioning.expectedPolicy, locations: [] },
                  },
                },
              ],
              step: provision,
            },
            {
              intents: [
                { ...assigned, payload: { ...third.assignment, code: 'OTHER' } },
                { ...assigned, payload: { ...third.assignment, expectedRevision: 1 } },
                {
                  ...assigned,
                  payload: { ...third.assignment, target: { kind: 'VARIANT', tenantId, variantId: 'other' } },
                },
              ],
              step: sku,
            },
          ]) {
            const call = ownerCall(context, [step]);
            yield* run(call.claim(token));
            for (const intent of intents) {
              const changed = { ...step.command, intent };
              yield* refused(canonical(context, step.effectId).resolve(changed));
              yield* refused(run(call.pin(token, [{ ...pinOf(step), resolved: changed }])));
            }
            // A claim whose lease ended pins nothing, however right the command is.
            yield* expire(step.effectId);
            yield* refused(run(call.pin(token, [pinOf(step)])));
            expect(yield* read(step.effectId)).toEqual([
              { call: null, command: null, receipt: null, state: 'attempting' },
            ]);
          }
        }),
      ),
  );

  suite.effect('refuses the same receipts as the canonical routine, and settles none of a refused answer', () =>
    provided(
      Effect.gen(function* sameReceipts() {
        const context = yield* ledger;
        const { expire, read, routeId, run, seed, tenantId, token } = context;
        const [first, second] = [newProduct(tenantId, routeId, 0), newProduct(tenantId, routeId, 1)];
        yield* seed([first.item, second.item]);
        const invocationId = crypto.randomUUID();
        const { productRef } = first.create.receipt;
        for (const { invalid, steps } of [
          {
            invalid: [
              { ...first.create.receipt, creation: { name: '' } },
              { ...first.create.receipt, creation: { variantId: 'extra' } },
              { ...first.create.receipt, initialVariantRef: null },
              { ...first.create.receipt, productRef: { ...productRef, tenantId: crypto.randomUUID() } },
              { ...first.create.receipt, priceGroupRef: productRef },
              { ...first.create.receipt, legalEntityRef: { resourceId: crypto.randomUUID() } },
              { _tag: 'ReadinessAxes', axisRevision: 1 },
              { _tag: 'Unknown' },
            ],
            steps: [first.create, second.create],
          },
          {
            invalid: [
              { _tag: 'ReadinessAxes', axisRevision: 0 },
              { _tag: 'ReadinessAxes' },
              { _tag: 'ReadinessAxes', axisRevision: 1, productRef },
              { _tag: 'ReadinessVariant', variantRevision: 1 },
            ],
            steps: [first.axes, second.axes],
          },
          {
            invalid: [{ _tag: 'ReadinessVariant', variantRevision: 'x' }],
            steps: [first.confirm, second.confirm],
          },
          { invalid: [{ _tag: 'ReadinessProduct' }], steps: [first.activate, second.activate] },
        ]) {
          const [subject, sibling] = steps;
          if (subject === undefined || sibling === undefined) {
            throw new Error('Every call has two effects');
          }
          const call = ownerCall(context, steps);
          yield* run(call.claim(token));
          yield* run(
            call.pin(
              token,
              steps.map((step) => pinOf(step)),
            ),
          );
          for (const receipt of invalid) {
            yield* refused(canonical(context, subject.effectId).receipt(receipt));
            yield* refused(
              run(
                call.answer(token, [answerOf(sibling, invocationId), { ...answerOf(subject, invocationId), receipt }]),
              ),
            );
          }
          const open = { call: call.identity.ownerCall, receipt: null, state: 'attempting' };
          for (const { command, effectId } of steps) {
            expect(yield* read(effectId)).toEqual([{ ...open, command }]);
          }
          // A lease that ended under one effect keeps the answer of the whole call out.
          yield* expire(sibling.effectId);
          yield* refused(
            run(
              call.answer(
                token,
                steps.map((step) => answerOf(step, invocationId)),
              ),
            ),
          );
          expect(yield* read(subject.effectId)).toEqual([{ ...open, command: subject.command }]);
          // A receipt an earlier attempt stored is kept: the same one settles, another one is refused.
          expect(yield* canonical(context, subject.effectId).receipt(subject.receipt)).toEqual(applied);
          yield* refused(
            run(
              call.answer(token, [{ ...answerOf(subject, invocationId), receipt: { ...subject.receipt, extra: 1 } }]),
            ),
          );
          expect(yield* run(call.answer(token, [answerOf(subject, invocationId)]))).toEqual(applied);
          expect(yield* read(subject.effectId)).toEqual([
            { ...open, command: subject.command, receipt: subject.receipt, state: 'settled' },
          ]);
        }
      }),
    ),
  );
});
