import { bulkOwnerActionItemInvocationId } from '@app/shared-contracts/bulk-owner-action-items';
import { Option, Schema } from 'effect';
import { assert, describe, expect, it } from 'effect-rstest';

import { symmyBulkOwnerOperationOf } from '../../shared/domain/symmy-bulk-owner-operations.ts';
import {
  mayBeWrittenElsewhere,
  releasedJobOwnerCalls,
  SymmyCommittedBulkAnswerSchema,
  SymmyReleasedJobEffectSchema,
  SymmyReleasedJobInvocationSchema,
} from '../../src/administration/settle-released-job.ts';
import {
  completedProductRef,
  completionAnswer,
  createdAnswer,
  createdBy,
  createdVariants,
  createdWith,
  creationRefused,
  readinessAnswer,
  readinessRefused,
  skuAnswer,
  stockAnswer,
  stockParts,
  stockRefused,
} from '../support/catalog-inventory-answers.fixture.ts';

const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const callId = 'df5dd235-f3fd-4459-95f2-d266ba115da7';
const bulkCallKey = '1fb8ab6d-5c38-5f3e-9d53-4d2f7f7f4c11';
const authority = 'job:worker:run:pinned';
const principalId = '6add58c3-e41d-4d5a-a231-f3b34d1bdd06';
const requestHash = '9'.repeat(64);

const CREATE = 'commerce.catalog.create-product';
const SKU = 'commerce.catalog.assign-sku';
const TEXT = 'commerce.catalog.set-product-localized-facts';
const AXES = 'commerce.catalog.govern-variant-axes';
const CONFIRM = 'commerce.catalog.confirm-variant-combination';
const ACTIVATE = 'commerce.catalog.update-product';
const UNIT = 'commerce.catalog.set-product-unit-target-divisibility';
const UNTYPED = 'commerce.catalog.decide-product-type-unnecessary';
const COMPLETE = 'commerce.catalog.complete-source-products-bulk';
const STOCK = 'commerce.inventory.provision-source-stock-item';

/** The resolved completion the ledger pinned, as the settlement reads it. */
const sentCompletion = {
  command: 'CatalogReadinessComplete',
  product: completedProductRef,
  target: completedProductRef,
  tenantId: completedProductRef.tenantId,
};
/** An effect a worker sent in the call and died holding; its claim has run out. */
const effect = (
  actionKey: string,
  index = 1,
  sentCommand: Schema.Json = actionKey === COMPLETE ? sentCompletion : null,
) =>
  Schema.decodeUnknownSync(SymmyReleasedJobEffectSchema)({
    actionKey,
    authContextRef: authority,
    bulkCallKey,
    dependsOn: [],
    effectId: id(index),
    effectKey: 'step',
    executorPrincipalId: principalId,
    expiredClaim: true,
    itemId: id(90),
    noReceipt: true,
    ownerInvocationId: null,
    requestHash,
    sentCommand,
    state: 'attempting',
    status: null,
    unclaimed: false,
    version: 2,
  });
type Answer = Readonly<Record<string, Schema.Json>>;
/** The committed call as the settlement reads it for one effect: the item as saved, and what SQL takes from it. */
const invocation = (
  actionKey: string,
  answer: Answer,
  overrides: Partial<typeof SymmyReleasedJobInvocationSchema.Encoded> = {},
  index = 1,
) => {
  const bulk = symmyBulkOwnerOperationOf(actionKey);
  assert.isDefined(bulk);
  const refused = answer['outcome'] === 'REFUSED';
  return Schema.decodeUnknownSync(SymmyReleasedJobInvocationSchema)({
    actionInvocationId: callId,
    actionKey: bulk.actionKey,
    authContextRef: authority,
    bulkAnswer: { itemKey: id(index), ...answer },
    change: null,
    changed: null,
    effectId: id(index),
    idempotencyKey: bulkCallKey,
    noReply: refused,
    outcome: null,
    principalId,
    requestHash,
    status: refused ? 'rejected' : 'succeeded',
    uncompleted: false,
    ...overrides,
  });
};
const endOf = (actionKey: string, answer: Answer) =>
  releasedJobOwnerCalls([effect(actionKey)], [invocation(actionKey, answer)]).pipe(
    Option.map(({ reconciled, refused }) => ({
      invocationId: reconciled.get(id(1))?.invocationId ?? null,
      status: reconciled.get(id(1))?.status ?? refused.get(id(1)),
    })),
    Option.getOrNull,
  );
/** Whether the settlement takes the answer for a completion pinned with this command. */
const endsWith = (sentCommand: Schema.Json, answer: Answer) =>
  Option.isSome(releasedJobOwnerCalls([effect(COMPLETE, 1, sentCommand)], [invocation(COMPLETE, answer)]));
/** An earlier committed call of the same delivery that carried the effect. */
const committed = (outcome: string) =>
  Schema.decodeUnknownSync(Schema.Array(SymmyCommittedBulkAnswerSchema))([
    { effectId: id(1), outcome, resultOutcome: null },
  ]);
const wrote = (status: string) => ({ invocationId: callId, status });
const refusedAs = (status: string) => ({ invocationId: null, status });

describe('a released job whose Catalog and Inventory calls committed without a reply', () => {
  it('tells a new Product from one an earlier command created by the id Catalog names', () => {
    const own = bulkOwnerActionItemInvocationId(callId, id(1));
    expect(endOf(CREATE, createdBy(own))).toEqual(wrote('accepted_change'));
    expect(endOf(CREATE, createdBy(id(77)))).toEqual(wrote('duplicate'));
    // The id the items of the call share, and the id of another item, are not the id of this one.
    expect(endOf(CREATE, createdBy(callId))).toEqual(wrote('duplicate'));
    expect(endOf(CREATE, createdBy(bulkOwnerActionItemInvocationId(callId, id(2))))).toEqual(wrote('duplicate'));
    expect(endOf(CREATE, creationRefused)).toEqual(refusedAs('conflict'));
  });

  it('leaves a creation that does not name its original or its first revision to a person', () => {
    const own = bulkOwnerActionItemInvocationId(callId, id(1));
    for (const answer of [
      createdAnswer({ initialVariantRevision: 1 }),
      createdAnswer({ businessOriginalCreateInvocationId: own }),
      createdAnswer({ businessOriginalCreateInvocationId: id(77) }),
      { outcome: 'COMPLETED', result: { businessOriginalCreateInvocationId: own, initialVariantRevision: 1 } },
    ]) {
      expect(endOf(CREATE, answer), JSON.stringify(answer)).toBeNull();
    }
  });

  it('leaves a creation whose Product does not hold the created Variant exactly once to a person', () => {
    for (const original of [bulkOwnerActionItemInvocationId(callId, id(1)), id(77)]) {
      for (const [name, variants] of Object.entries(createdVariants)) {
        expect(endOf(CREATE, createdWith(original, variants)), name).toBeNull();
      }
    }
  });

  it('reads what a readiness step changed from the result of exactly that step', () => {
    for (const [actionKey, step, another] of [
      [AXES, 'AXES', 'CONFIRM'],
      [CONFIRM, 'CONFIRM', 'ACTIVATE'],
      [ACTIVATE, 'ACTIVATE', 'AXES'],
      [UNIT, 'UNIT', 'UNTYPED'],
      [UNTYPED, 'UNTYPED', 'UNIT'],
    ] as const) {
      expect(endOf(actionKey, readinessAnswer(step, true))).toEqual(wrote('accepted_change'));
      expect(endOf(actionKey, readinessAnswer(step, false))).toEqual(wrote('accepted_no_change'));
      expect(endOf(actionKey, readinessAnswer(another, true)), another).toBeNull();
      expect(endOf(actionKey, { outcome: 'COMPLETED', result: { result: {}, step } })).toBeNull();
      expect(endOf(actionKey, { outcome: 'COMPLETED', result: { changed: true } })).toBeNull();
      expect(endOf(actionKey, readinessRefused)).toEqual(refusedAs('conflict'));
    }
  });

  it('reads a Product completed at once from its own answer, and from no single step', () => {
    expect(endOf(COMPLETE, completionAnswer(true))).toEqual(wrote('accepted_change'));
    expect(endOf(COMPLETE, completionAnswer(false))).toEqual(wrote('accepted_no_change'));
    expect(endOf(COMPLETE, readinessRefused)).toEqual(refusedAs('conflict'));
    for (const answer of [readinessAnswer('ACTIVATE', true), skuAnswer({ changed: true })]) {
      expect(endOf(COMPLETE, answer), JSON.stringify(answer)).toBeNull();
    }
    // Nor does its answer end a step.
    expect(endOf(ACTIVATE, completionAnswer(true))).toBeNull();
  });

  it('takes the answer of a completed Product only for the Product its pinned command names', () => {
    const other = { ...completedProductRef, resourceId: id(78) };
    const foreign = { ...completedProductRef, tenantId: id(79) };
    for (const changed of [true, false]) {
      expect(endsWith(sentCompletion, completionAnswer(changed))).toBe(true);
      expect(endsWith(sentCompletion, completionAnswer(changed, other))).toBe(false);
      expect(endsWith(sentCompletion, completionAnswer(changed, foreign))).toBe(false);
    }
    // A command that is missing, is another one or does not name its own target in this Tenant proves nothing.
    for (const [name, sentCommand, answered] of [
      ['missing', null, completedProductRef],
      ['another command', { ...sentCompletion, command: 'CatalogUpdateProduct' }, completedProductRef],
      ['no target', { ...sentCompletion, target: null }, completedProductRef],
      ['another target', { ...sentCompletion, target: other }, completedProductRef],
      ['another product', { ...sentCompletion, product: other }, completedProductRef],
      ['another Tenant', { ...sentCompletion, product: foreign, target: foreign }, foreign],
    ] as const) {
      expect(endsWith(sentCommand, completionAnswer(true, answered)), name).toBe(false);
      expect(endsWith(sentCommand, readinessRefused), name).toBe(false);
    }
  });

  it('reads a stock item as changed when the call established any part of it', () => {
    for (const part of stockParts) {
      expect(endOf(STOCK, stockAnswer([part])), part).toEqual(wrote('accepted_change'));
    }
    expect(endOf(STOCK, stockAnswer([]))).toEqual(wrote('accepted_no_change'));
    for (const broken of [{ positions: [] }, { binding: null }, { stockItem: { disposition: 'FOUND' } }]) {
      expect(endOf(STOCK, stockAnswer([], broken)), JSON.stringify(broken)).toBeNull();
    }
    expect(endOf(STOCK, stockRefused)).toEqual(refusedAs('invalid'));
  });

  it('takes a code only as Catalog states it, and a text as before', () => {
    expect(endOf(SKU, skuAnswer({ changed: true }))).toEqual(wrote('accepted_change'));
    expect(endOf(SKU, skuAnswer({ changed: false }))).toEqual(wrote('accepted_no_change'));
    expect(endOf(SKU, skuAnswer({}))).toBeNull();
    expect(endOf(TEXT, skuAnswer({ changed: false }))).toEqual(wrote('accepted_no_change'));
    expect(endOf(TEXT, skuAnswer({}))).toBeNull();
  });

  it('settles every item of one call by its own answer, a refused and a rolled back one too', () => {
    const effects = [1, 2, 3, 4].map((index) => effect(AXES, index));
    const calls = Option.getOrThrow(
      releasedJobOwnerCalls(effects, [
        invocation(AXES, readinessAnswer('AXES', true), {}, 1),
        invocation(AXES, readinessAnswer('AXES', false), {}, 2),
        invocation(AXES, readinessRefused, {}, 3),
        invocation(AXES, { outcome: 'UNAVAILABLE' }, { status: 'rolled_back' }, 4),
      ]),
    );
    expect(Object.fromEntries(calls.reconciled)).toEqual({
      [id(1)]: wrote('accepted_change'),
      [id(2)]: wrote('accepted_no_change'),
    });
    expect(Object.fromEntries(calls.refused)).toEqual({ [id(3)]: 'conflict' });
    expect(calls.rejectedInvocationIds).toEqual([callId]);
  });

  it('takes no effect a call answers twice, a rolled back answer included', () => {
    const done = readinessAnswer('AXES', true);
    const undone = { outcome: 'UNAVAILABLE' };
    const row = (answer: Answer) => invocation(AXES, answer, answer === undone ? { status: 'rolled_back' } : {});
    expect(Option.isSome(releasedJobOwnerCalls([effect(AXES)], [row(undone)]))).toBe(true);
    for (const answers of [
      [undone, done],
      [done, undone],
      [undone, undone],
      [undone, readinessRefused],
      [done, done],
    ]) {
      const calls = releasedJobOwnerCalls([effect(AXES)], answers.map(row));
      expect(Option.isNone(calls), JSON.stringify(answers.map(({ outcome }) => outcome))).toBe(true);
    }
  });

  it('takes neither an answer nor a refusal of a call that is not exactly the pinned one', () => {
    for (const [actionKey, answer] of [
      [CREATE, createdBy(bulkOwnerActionItemInvocationId(callId, id(1)))],
      [CREATE, creationRefused],
      [AXES, readinessAnswer('AXES', true)],
      [AXES, readinessRefused],
      [COMPLETE, completionAnswer(true)],
      [COMPLETE, readinessRefused],
      [STOCK, stockAnswer(['stockItem'])],
      [STOCK, stockRefused],
    ] as const) {
      expect(endOf(actionKey, answer)).not.toBeNull();
      for (const other of [
        { authContextRef: 'job:worker:run:another' },
        { authContextRef: null },
        { principalId: callId },
        { requestHash: '8'.repeat(64) },
        // Its single command, which a Product completed at once does not have.
        { actionKey: actionKey === COMPLETE ? ACTIVATE : actionKey },
        { idempotencyKey: id(1) },
        { uncompleted: true },
        { bulkAnswer: null },
        { bulkAnswer: { ...answer, itemKey: id(2) } },
      ]) {
        const calls = releasedJobOwnerCalls([effect(actionKey)], [invocation(actionKey, answer, other)]);
        expect(Option.isNone(calls), JSON.stringify({ actionKey, other })).toBe(true);
      }
      const twice = [invocation(actionKey, answer), invocation(actionKey, answer)];
      expect(Option.isNone(releasedJobOwnerCalls([effect(actionKey)], twice))).toBe(true);
      const live = { ...effect(actionKey), expiredClaim: false, ownerInvocationId: Option.none() };
      expect(Option.isNone(releasedJobOwnerCalls([live], []))).toBe(true);
    }
  });

  it('does not settle a refusal while an earlier call may have written the effect', () => {
    const calls = Option.getOrThrow(releasedJobOwnerCalls([effect(AXES)], [invocation(AXES, readinessRefused)]));
    expect(mayBeWrittenElsewhere([effect(AXES)], calls.reconciled, committed('REFUSED'))).toBe(false);
    expect(mayBeWrittenElsewhere([effect(AXES)], calls.reconciled, committed('COMPLETED'))).toBe(true);
  });
});
