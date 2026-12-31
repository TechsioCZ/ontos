import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  mayBeWrittenElsewhere,
  releasedJobOwnerCalls,
  releasedJobSettlement,
  SymmyCommittedBulkAnswerSchema,
  SymmyReleasedJobEffectSchema,
  SymmyReleasedJobInvocationSchema,
  SymmyReleasedJobItemSchema,
} from '../../src/administration/settle-released-job.ts';

const customer = '3d31746d-ce29-4a53-ba81-f7519bd34549';
const contact = '2cf27784-a6d7-49a5-897e-52c6344e5d30';
const address = '69c63450-5f86-4586-b5de-cbe6cb6c991c';
const items = Schema.decodeUnknownSync(Schema.Array(SymmyReleasedJobItemSchema))([
  { itemId: customer, itemKey: 'customer-0' },
  { itemId: contact, itemKey: 'contact-0-0' },
  { itemId: address, itemKey: 'address-0-0' },
]);
const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
/** A dependency the way the settlement reads it: a bare effect key of the same item has no item key. */
const on = (effectKey: string, itemKey: string | null = null) => ({ effectKey, itemKey });
const effect = (
  index: number,
  itemId: string,
  effectKey: string,
  dependsOn: readonly ReturnType<typeof on>[],
  state = 'planned',
  status: string | null = null,
) =>
  Schema.decodeUnknownSync(SymmyReleasedJobEffectSchema)({
    actionKey: `fixture.${effectKey}`,
    authContextRef: null,
    bulkCallKey: null,
    dependsOn,
    effectId: id(index),
    effectKey,
    executorPrincipalId: null,
    expiredClaim: false,
    itemId,
    noReceipt: true,
    ownerInvocationId: null,
    requestHash: null,
    sentCommand: null,
    state,
    status,
    unclaimed: true,
    version: 0,
  });

describe('a released Symmy job settles as its worker would have', () => {
  it('denies an uncertain Party create and leaves everything behind it unsupported', () => {
    const settlement = releasedJobSettlement(
      [
        effect(1, customer, 'party-create', [], 'indeterminate'),
        effect(2, customer, 'counterparty-onboard', [on('party-create')]),
        effect(3, customer, 'counterparty-profile', [on('counterparty-onboard')]),
        effect(4, contact, 'contact-add', [on('party-create', 'customer-0')]),
        effect(5, address, 'address-add', [
          on('counterparty-onboard', 'customer-0'),
          on('counterparty-profile', 'customer-0'),
        ]),
      ],
      items,
    );
    expect(Object.fromEntries(settlement)).toEqual({
      [id(1)]: 'denied',
      [id(2)]: 'unsupported',
      [id(3)]: 'unsupported',
      [id(4)]: 'unsupported',
      [id(5)]: 'unsupported',
    });
  });

  it('denies an unfinished effect whose dependencies were accepted and keeps settled work out of it', () => {
    const settlement = releasedJobSettlement(
      [
        effect(1, customer, 'party-create', [], 'settled', 'accepted_change'),
        effect(2, customer, 'counterparty-profile', [on('party-create')], 'settled', 'accepted_no_change'),
        effect(3, customer, 'ico-set', [on('counterparty-profile')], 'indeterminate'),
        effect(4, contact, 'contact-add', [on('party-create', 'customer-0')], 'indeterminate'),
        effect(5, address, 'address-add', [on('counterparty-onboard', 'customer-0')]),
      ],
      items,
    );
    // The address names a dependency the job does not hold: it can only be unsupported.
    expect(Object.fromEntries(settlement)).toEqual({
      [id(3)]: 'denied',
      [id(4)]: 'denied',
      [id(5)]: 'unsupported',
    });
  });
});

const executor = '6add58c3-e41d-4d5a-a231-f3b34d1bdd06';
const ownerRequest = '9'.repeat(64);
const invocationId = 'df5dd235-f3fd-4459-95f2-d266ba115da7';
/** An effect whose owner call was pinned (executor and request) and, after a lost reply, recorded by recovery. */
const pinnedConfirm = (ownerInvocationId: string | null = invocationId) =>
  Schema.decodeUnknownSync(SymmyReleasedJobEffectSchema)({
    actionKey: 'commerce.catalog.confirm-variant-combination',
    authContextRef: null,
    bulkCallKey: null,
    dependsOn: [],
    effectId: id(1),
    effectKey: 'readiness-confirm',
    executorPrincipalId: executor,
    expiredClaim: false,
    itemId: customer,
    noReceipt: true,
    ownerInvocationId,
    requestHash: ownerRequest,
    sentCommand: null,
    state: 'indeterminate',
    status: null,
    unclaimed: true,
    version: 15,
  });
const ownerCall = (overrides: Partial<typeof SymmyReleasedJobInvocationSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(SymmyReleasedJobInvocationSchema)({
    actionInvocationId: invocationId,
    actionKey: 'commerce.catalog.confirm-variant-combination',
    authContextRef: null,
    bulkAnswer: null,
    change: null,
    changed: false,
    effectId: id(1),
    idempotencyKey: id(1),
    noReply: false,
    outcome: null,
    principalId: executor,
    requestHash: ownerRequest,
    status: 'succeeded',
    uncompleted: false,
    ...overrides,
  });

describe('a released Symmy job keeps what its owner committed', () => {
  it('settles an effect from the owner call that committed after its caller timed out', () => {
    const calls = Option.getOrUndefined(releasedJobOwnerCalls([pinnedConfirm()], [ownerCall()]));
    expect(calls === undefined ? undefined : Object.fromEntries(calls.reconciled)).toEqual({
      [id(1)]: { invocationId, status: 'accepted_no_change' },
    });
    expect(calls?.uncommitted).toEqual([]);
    const changed = releasedJobOwnerCalls([pinnedConfirm(null)], [ownerCall({ changed: true })]);
    expect(Option.getOrUndefined(changed)?.reconciled.get(id(1))).toEqual({ invocationId, status: 'accepted_change' });
    // Behind it, a never-run step is withdrawn, not left unsupported.
    const settlement = releasedJobSettlement(
      [
        { ...pinnedConfirm(), state: 'settled', status: Option.some('accepted_no_change') },
        effect(2, customer, 'readiness-activate', [on('readiness-confirm')]),
      ],
      items,
    );
    expect(Object.fromEntries(settlement)).toEqual({ [id(2)]: 'denied' });
  });

  it('refuses an owner call that failed, differs, states no change result or is not the one recorded', () => {
    const other = '0a885080-ca9c-4f74-8877-75e243ce9f15';
    const refusedCalls = [
      [pinnedConfirm(), [ownerCall({ status: 'failed' })]],
      [pinnedConfirm(), [ownerCall({ requestHash: '8'.repeat(64) })]],
      [pinnedConfirm(), [ownerCall({ principalId: '4a0b6ea9-cf88-4831-9c6a-10ac1b04b77d' })]],
      [pinnedConfirm(), [ownerCall({ actionKey: 'commerce.catalog.update-product' })]],
      [pinnedConfirm(), [ownerCall({ changed: null })]],
      [pinnedConfirm(other), [ownerCall()]],
      [pinnedConfirm(), []],
      [pinnedConfirm(), [ownerCall(), ownerCall({ actionInvocationId: other })]],
      [pinnedConfirm(), [ownerCall({ status: 'received', uncompleted: true })]],
    ] as const;
    for (const [pinned, invocations] of refusedCalls) {
      expect(Option.isNone(releasedJobOwnerCalls([pinned], invocations))).toBe(true);
    }
    // An uncommitted call under an effect with no recorded invocation stays fenced.
    const fenced = releasedJobOwnerCalls([pinnedConfirm(null)], [ownerCall({ status: 'received', uncompleted: true })]);
    expect(Option.getOrUndefined(fenced)?.uncommitted).toEqual([invocationId]);
  });

  it('takes nothing of a call sent alone under another authority than the one pinned', () => {
    const authContextRef = 'job:worker:run:pinned';
    for (const recorded of [invocationId, null]) {
      const effectOfRun = { ...pinnedConfirm(recorded), authContextRef: Option.some(authContextRef) };
      expect(Option.isSome(releasedJobOwnerCalls([effectOfRun], [ownerCall({ authContextRef })]))).toBe(true);
      for (const other of ['job:worker:run:another', null]) {
        expect(Option.isNone(releasedJobOwnerCalls([effectOfRun], [ownerCall({ authContextRef: other })]))).toBe(true);
      }
    }
    const waiting = { ...pinnedConfirm(null), authContextRef: Option.some(authContextRef) };
    const open = { status: 'received', uncompleted: true };
    expect(Option.isSome(releasedJobOwnerCalls([waiting], [ownerCall({ ...open, authContextRef })]))).toBe(true);
    expect(
      Option.isNone(
        releasedJobOwnerCalls([waiting], [ownerCall({ ...open, authContextRef: 'job:worker:run:another' })]),
      ),
    ).toBe(true);
  });
});

describe('a dead customer import after Core rejected Party creation', () => {
  const actionKey = 'party.registry.create-party';
  const authContextRef = Option.some('pinned-authority');
  const create = {
    ...pinnedConfirm(null),
    actionKey: Schema.decodeUnknownSync(SymmyReleasedJobEffectSchema.fields.actionKey)(actionKey),
    authContextRef,
    effectKey: Schema.decodeUnknownSync(SymmyReleasedJobEffectSchema.fields.effectKey)('party-create'),
    expiredClaim: true,
    state: 'attempting',
    unclaimed: false,
  };
  const rejected = {
    ...ownerCall({ actionKey, changed: null, status: 'rejected' }),
    authContextRef,
    noReply: true,
  };
  it('records the exact refusal and denies only the root after expiry or an uncertain attempt', () => {
    for (const root of [create, { ...create, expiredClaim: false, state: 'indeterminate', unclaimed: true }]) {
      const calls = Option.getOrUndefined(releasedJobOwnerCalls([root], [rejected]));
      expect(calls?.rejectedInvocationIds).toEqual([invocationId]);
      expect(calls?.reconciled.size).toBe(0);
      expect(calls?.uncommitted).toEqual([]);
      const dependent = effect(2, customer, 'counterparty-onboard', [on('party-create')]);
      expect(Object.fromEntries(releasedJobSettlement([root, dependent], items))).toEqual({
        [id(1)]: 'denied',
        [id(2)]: 'unsupported',
      });
    }
  });
  it('never takes a live claim or infers a rejection from missing, differing or contradictory evidence', () => {
    for (const root of [
      { ...create, expiredClaim: false },
      { ...create, noReceipt: false },
      { ...create, ownerInvocationId: pinnedConfirm().ownerInvocationId },
      { ...create, authContextRef: Option.none<string>() },
      { ...create, effectKey: pinnedConfirm().effectKey },
      { ...create, actionKey: pinnedConfirm().actionKey },
    ]) {
      expect(Option.isNone(releasedJobOwnerCalls([root], [rejected]))).toBe(true);
    }
    for (const calls of [
      [],
      [rejected, rejected],
      [ownerCall()],
      [{ ...rejected, status: 'failed' }],
      [{ ...rejected, uncompleted: true }],
      [{ ...rejected, authContextRef: Option.some('different') }],
      [{ ...rejected, requestHash: Option.some('other') }],
      [{ ...rejected, principalId: Option.none() }],
      [{ ...rejected, noReply: false }],
    ]) {
      expect(Option.isNone(releasedJobOwnerCalls([create], calls))).toBe(true);
    }
  });
});

describe('a released customer import whose owner calls carried several effects', () => {
  const actionKey = 'party.registry.create-party';
  const bulkActionKey = 'party.registry.create-parties-bulk';
  const bulkCallKey = '1fb8ab6d-5c38-5f3e-9d53-4d2f7f7f4c11';
  const member = (index: number) =>
    Schema.decodeUnknownSync(SymmyReleasedJobEffectSchema)({
      actionKey,
      authContextRef: 'pinned-authority',
      bulkCallKey,
      dependsOn: [],
      effectId: id(index),
      effectKey: 'party-create',
      executorPrincipalId: executor,
      expiredClaim: false,
      itemId: customer,
      noReceipt: true,
      ownerInvocationId: null,
      requestHash: ownerRequest,
      sentCommand: null,
      state: 'indeterminate',
      status: null,
      unclaimed: true,
      version: 2,
    });
  /** The same effect as its worker left it when it died holding its claim. */
  const expired = (index: number) => ({
    ...member(index),
    expiredClaim: true,
    state: 'attempting',
    unclaimed: false,
  });
  const answered = (index: number, overrides: Partial<typeof SymmyReleasedJobInvocationSchema.Encoded> = {}) =>
    ownerCall({
      actionKey: bulkActionKey,
      authContextRef: 'pinned-authority',
      changed: true,
      effectId: id(index),
      idempotencyKey: bulkCallKey,
      ...overrides,
    });
  const refusal = { changed: null, noReply: true, status: 'rejected' };
  const open = { changed: null, noReply: true, status: 'received', uncompleted: true };
  const rolledBack = { changed: null, status: 'rolled_back' };

  it('settles each effect from its own item of the one committed call', () => {
    // The third item was rolled back, so the call is no invocation of its effect.
    const calls = releasedJobOwnerCalls([member(1), member(2), member(3)], [answered(1), answered(2, refusal)]);
    const read = Option.getOrThrow(calls);
    expect(Object.fromEntries(read.reconciled)).toEqual({ [id(1)]: { invocationId, status: 'accepted_change' } });
    expect(read.rejectedInvocationIds).toEqual([invocationId]);
    expect(read.uncommitted).toEqual([]);
  });

  it('names a call that is still open once and keeps it behind the cancelled fence', () => {
    const calls = releasedJobOwnerCalls([member(1), member(2)], [answered(1, open), answered(2, open)]);
    expect(Option.getOrThrow(calls).uncommitted).toEqual([invocationId]);
  });

  it('settles an expired claim from the exact answer to its call, and from nothing less', () => {
    const read = Option.getOrThrow(
      releasedJobOwnerCalls(
        [expired(1), expired(2), expired(3)],
        [answered(1), answered(2, refusal), answered(3, rolledBack)],
      ),
    );
    expect(Object.fromEntries(read.reconciled)).toEqual({ [id(1)]: { invocationId, status: 'accepted_change' } });
    expect(read.rejectedInvocationIds).toEqual([invocationId]);
    for (const invocations of [
      [],
      [answered(1, open)],
      [answered(1, { changed: null })],
      [answered(1, { authContextRef: 'another-authority' })],
      [answered(1), answered(1)],
    ]) {
      expect(Option.isNone(releasedJobOwnerCalls([expired(1)], invocations))).toBe(true);
    }
    // A claim sent alone needs the authority it pinned as well.
    const alone = { ...expired(1), bulkCallKey: Option.none() };
    const answer = answered(1, { actionKey, idempotencyKey: id(1) });
    expect(Option.isSome(releasedJobOwnerCalls([alone], [answer]))).toBe(true);
    expect(Option.isNone(releasedJobOwnerCalls([{ ...alone, authContextRef: Option.none() }], [answer]))).toBe(true);
  });

  it('refuses every answer to a call that is not exactly the pinned one', () => {
    for (const outcome of [{}, refusal, rolledBack, open]) {
      expect(Option.isSome(releasedJobOwnerCalls([member(1)], [answered(1, outcome)]))).toBe(true);
      for (const other of [
        { authContextRef: 'another-authority' },
        { authContextRef: null },
        { principalId: invocationId },
        { requestHash: '8'.repeat(64) },
        { actionKey },
        { idempotencyKey: id(1) },
      ]) {
        const calls = releasedJobOwnerCalls([member(1)], [answered(1, { ...outcome, ...other })]);
        expect(Option.isNone(calls), JSON.stringify({ ...outcome, ...other })).toBe(true);
      }
      const unpinned = { ...member(1), authContextRef: Option.none<string>() };
      expect(
        Option.isNone(releasedJobOwnerCalls([unpinned], [answered(1, { ...outcome, authContextRef: null })])),
      ).toBe(true);
    }
  });

  it('refuses a committed call that is not the pinned one or states no answer', () => {
    for (const invocation of [
      answered(1, { idempotencyKey: id(1) }),
      answered(1, { actionKey }),
      answered(1, { requestHash: '8'.repeat(64) }),
      answered(1, { changed: null }),
    ]) {
      expect(Option.isNone(releasedJobOwnerCalls([member(1)], [invocation]))).toBe(true);
    }
  });
});

const answerOf = (outcome: string | null, change: string | null = null) => ({ change, changed: null, outcome });

const statusOf = (actionKey: string, answer: ReturnType<typeof answerOf>) => {
  const price = {
    ...pinnedConfirm(null),
    actionKey: Schema.decodeUnknownSync(SymmyReleasedJobEffectSchema.fields.actionKey)(actionKey),
  };
  return releasedJobOwnerCalls([price], [ownerCall({ actionKey, ...answer })]).pipe(
    Option.flatMap(({ reconciled }) => Option.fromUndefinedOr(reconciled.get(id(1)))),
    Option.map(({ status }) => status),
    Option.getOrUndefined,
  );
};

describe('a released job whose Prices Pricing answered', () => {
  const ACCEPTED = 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED';
  it('settles a definition sent alone as what Pricing says it did, held and invalid ones too', () => {
    const define = 'commerce.pricing.define-price';
    expect(statusOf(define, answerOf(ACCEPTED, 'CREATED'))).toBe('accepted_change');
    expect(statusOf(define, answerOf(ACCEPTED, 'REVISED'))).toBe('accepted_change');
    expect(statusOf(define, answerOf(ACCEPTED, 'REUSED'))).toBe('accepted_no_change');
    expect(statusOf(define, answerOf('PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD'))).toBe('unresolved');
    expect(statusOf(define, answerOf('PRICE_SOURCE_ASSERTION_KNOWN_INVALID'))).toBe('invalid');
  });

  it('settles a revision as what Pricing says it did', () => {
    const revise = 'commerce.pricing.revise-price';
    expect(statusOf(revise, answerOf('PRICE_REVISION_CREATED'))).toBe('accepted_change');
    expect(statusOf(revise, answerOf('PRICE_REVISION_UNCHANGED'))).toBe('accepted_no_change');
  });

  it('leaves a reply that does not say what became of the Price to a person', () => {
    const define = 'commerce.pricing.define-price';
    for (const answer of [
      // Pricing saved replies before they stated the change.
      answerOf(ACCEPTED),
      answerOf(ACCEPTED, 'SOMETHING_ELSE'),
      answerOf('PRICE_SOURCE_ASSERTION_DEPENDENCY_UNAVAILABLE'),
      answerOf(null, 'CREATED'),
      answerOf(null),
    ]) {
      expect(statusOf(define, answer), JSON.stringify(answer)).toBeUndefined();
    }
    // Only Pricing names what it did this way.
    expect(statusOf('commerce.catalog.update-product', answerOf(ACCEPTED, 'CREATED'))).toBeUndefined();
  });

  it('denies a Price that Pricing refused in the exact call it was sent in, and what waited for it', () => {
    const bulkCallKey = '1fb8ab6d-5c38-5f3e-9d53-4d2f7f7f4c11';
    const bulkActionKey = 'commerce.pricing.define-prices-bulk';
    const price = Schema.decodeUnknownSync(SymmyReleasedJobEffectSchema)({
      ...Schema.encodeSync(SymmyReleasedJobEffectSchema)(pinnedConfirm(null)),
      actionKey: 'commerce.pricing.define-price',
      authContextRef: 'pinned-authority',
      bulkCallKey,
      effectKey: 'price-define',
    });
    const refusedItem = (overrides: Partial<typeof SymmyReleasedJobInvocationSchema.Encoded> = {}) =>
      ownerCall({
        actionKey: bulkActionKey,
        authContextRef: 'pinned-authority',
        changed: null,
        idempotencyKey: bulkCallKey,
        noReply: true,
        status: 'rejected',
        ...overrides,
      });
    const calls = Option.getOrThrow(releasedJobOwnerCalls([price], [refusedItem()]));
    expect(calls.rejectedInvocationIds).toEqual([invocationId]);
    expect(calls.reconciled.size).toBe(0);
    const waiting = effect(2, customer, 'after', [on('price-define')]);
    expect(Object.fromEntries(releasedJobSettlement([price, waiting], items))).toEqual({
      [id(1)]: 'denied',
      [id(2)]: 'unsupported',
    });
    for (const other of [
      refusedItem({ requestHash: '8'.repeat(64) }),
      refusedItem({ principalId: invocationId }),
      refusedItem({ authContextRef: 'another-authority' }),
      refusedItem({ actionKey: 'commerce.pricing.define-price' }),
      refusedItem({ idempotencyKey: id(1) }),
      refusedItem({ status: 'failed' }),
      refusedItem({ uncompleted: true }),
      // The call committed and names no answer for this Price.
      refusedItem({ noReply: false, status: 'succeeded' }),
    ]) {
      expect(Option.isNone(releasedJobOwnerCalls([price], [other])), JSON.stringify(other)).toBe(true);
    }
  });

  it('keeps what waited for a held Price from counting as accepted', () => {
    const held = { ...pinnedConfirm(), state: 'settled', status: Option.some('unresolved') };
    const settlement = releasedJobSettlement([held, effect(2, customer, 'after', [on('readiness-confirm')])], items);
    expect(Object.fromEntries(settlement)).toEqual({ [id(2)]: 'unsupported' });
  });
});

describe('a released job whose effects left a committed bulk call', () => {
  const answers = Schema.decodeUnknownSync(Schema.Array(SymmyCommittedBulkAnswerSchema));
  const price = (index: number) =>
    Schema.decodeUnknownSync(SymmyReleasedJobEffectSchema)({
      ...Schema.encodeSync(SymmyReleasedJobEffectSchema)(pinnedConfirm(null)),
      actionKey: 'commerce.pricing.define-price',
      effectId: id(index),
      effectKey: 'price-define',
    });
  const prices = [price(1), price(2)];
  const answer = (outcome: string | null, effectId: string | null = id(1), resultOutcome: string | null = null) => ({
    effectId,
    outcome,
    resultOutcome,
  });
  const created = answer('COMPLETED', id(1), 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED');
  const reconciledAs = (status: 'accepted_change' | 'accepted_no_change' | 'invalid' | 'unresolved') =>
    new Map([[id(1), { invocationId, status }]]);
  const none = new Map<string, never>();

  it('never withdraws an effect such a call completed, or may have', () => {
    for (const answered of [created, answer('SOMETHING_ELSE'), answer('COMPLETED'), answer(null), answer(null, null)]) {
      expect(
        mayBeWrittenElsewhere(prices, none, answers([answer('REFUSED', id(2)), answered])),
        answered.outcome ?? 'none',
      ).toBe(true);
    }
  });

  it('never reports a written Price as held, invalid or refused by the call it was sent in again', () => {
    const again = [
      {
        answered: answer('COMPLETED', id(1), 'PRICE_SOURCE_ASSERTION_UNRESOLVED_HELD'),
        ends: reconciledAs('unresolved'),
      },
      { answered: answer('COMPLETED', id(1), 'PRICE_SOURCE_ASSERTION_KNOWN_INVALID'), ends: reconciledAs('invalid') },
      { answered: answer('REFUSED'), ends: none },
    ];
    for (const { answered, ends } of again) {
      expect(
        mayBeWrittenElsewhere(prices, ends, answers([created, answered])),
        answered.resultOutcome ?? 'refused',
      ).toBe(true);
      // Alone, that answer is the end of a Price nobody wrote.
      expect(mayBeWrittenElsewhere(prices, ends, answers([answered]))).toBe(false);
    }
  });

  it('keeps a Price the later call accepted, and withdraws one no call wrote', () => {
    for (const status of ['accepted_change', 'accepted_no_change'] as const) {
      expect(mayBeWrittenElsewhere([price(1)], reconciledAs(status), answers([created]))).toBe(false);
    }
    const settledElsewhere = answer('COMPLETED', id(3));
    expect(
      mayBeWrittenElsewhere(prices, none, answers([answer('REFUSED'), answer('UNAVAILABLE', id(2)), settledElsewhere])),
    ).toBe(false);
    expect(mayBeWrittenElsewhere(prices, none, [])).toBe(false);
    // Nothing of an Action without a bulk form was ever in such a call.
    const { actionKey } = SymmyReleasedJobEffectSchema.fields;
    const gtin = {
      ...pinnedConfirm(null),
      actionKey: Schema.decodeUnknownSync(actionKey)('commerce.catalog.confirm-gtin'),
    };
    expect(mayBeWrittenElsewhere([gtin], none, answers([answer(null, null)]))).toBe(false);
    // A readiness step has one, so a call of it that cannot be read keeps the job open.
    expect(mayBeWrittenElsewhere([pinnedConfirm(null)], none, answers([answer(null, null)]))).toBe(true);
  });
});
