import { failClosedOwnerAuthorizationOverlay, OwnerAuthorizationOverlay } from '@app/core-runtime';
import type {
  OperationalScope,
  OwnerAuthorizationInput,
  OwnerAuthorizationOverlayService,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { Context, DateTime, Effect, Layer, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { withAssortmentOwnerAuthorizationOverlay } from '../../api/index.ts';
import {
  AssortmentOwnerCurrentness,
  assortmentAuthorizationCurrentForTransaction,
  assortmentCurrentnessFacts,
  assortmentCurrentnessTargetFromFacts,
  assortmentOwnerAuthorizationOverlay,
  assortmentOwnerAuthorizationOverlayLive,
} from '../../src/services/assortment-currentness.ts';
import type {
  AssortmentCurrentnessTarget,
  AssortmentSelectorTarget,
} from '../../src/services/assortment-currentness.ts';
import { policyRoutineRow } from '../support/policy-record-rows.ts';
import type { TestPolicyRow } from '../support/policy-record-rows.ts';
import {
  categoryReadPath,
  productReadPath,
  relayingScope,
  selectorOwnerNetwork,
} from '../support/selector-owner-network.ts';
import { historicalOwnerTarget } from '../../../../packages/core-runtime/tests/support/historical-owner-targets.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const scope = {
  authContextRef: 'owner-current-test',
  authMethod: 'session',
  correlationId: 'owner-current-test',
  legalEntityId,
  principalId: '20000000-0000-4000-8000-000000000001',
  tenantId,
} satisfies OperationalScope;
const at = new Date('2026-09-28T09:00:00.000Z');
const futureAt = new Date('2099-01-01T00:00:00.000Z');
const operationAt = DateTime.makeUnsafe(at);
const afterFutureAt = DateTime.makeUnsafe(futureAt);
const stableRule = {
  createdAt: at,
  stableCode: 'policy.example',
  stableRuleId: 'stable-rule-1',
  tenantId,
};
const stableRuleTarget = {
  moduleId: 'commerce.assortment',
  resourceId: 'stable-rule-1',
  resourceType: 'commerce.assortment.stable-rule',
  tenantId,
} as const;
const revisionTarget = {
  effect: 'ALLOW',
  kind: 'assortment_rule',
  mode: 'revision_create',
  purpose: 'VISIBILITY',
  selectorKind: 'ALL',
  stableRule: stableRuleTarget,
} as const;
const visibilityRevision = {
  effect: 'ALLOW',
  purpose: 'VISIBILITY',
  recordedAt: at,
  revisionNumber: 1,
  ruleRevisionId: 'rule-revision-1',
  selectorKind: 'ALL',
  semanticFingerprint: 'a'.repeat(64),
  stableRuleId: 'stable-rule-1',
};
/** One live VISIBILITY Rule as stored. */
const liveRule = { revision: [visibilityRevision], rule: [stableRule] };

const query = <Rows extends readonly object[]>(rows: Rows | Effect.Effect<Rows, unknown>) => {
  const effect = (Effect.isEffect(rows) ? rows : Effect.succeed(rows)) as Effect.Effect<Rows> & {
    from: () => typeof effect;
    limit: () => typeof effect;
    where: () => typeof effect;
  };
  effect.from = () => effect;
  effect.limit = () => effect;
  effect.where = () => effect;
  return effect;
};
const transaction = (
  selects: readonly (readonly TestPolicyRow[] | Effect.Effect<readonly TestPolicyRow[], unknown>)[],
) => {
  let index = 0;
  const answerNext = () => {
    const current = index;
    index += 1;
    return selects[current] ?? [];
  };
  return {
    // Rules, Revisions and Bindings answer through owner routines, Boundaries through selects, in one stated order.
    invoke: () => {
      const rows = answerNext();
      return (Effect.isEffect(rows) ? rows : Effect.succeed(rows)).pipe(
        Effect.map((found) => found.map(policyRoutineRow)),
      );
    },
    scope: { legalEntityId, tenantId },
    select: () => query(answerNext()),
  } as unknown as ScopedTransactionExecutor;
};

interface Stored {
  readonly binding?: readonly TestPolicyRow[];
  readonly bindingEnd?: readonly TestPolicyRow[];
  readonly retirement?: readonly TestPolicyRow[];
  readonly revision?: readonly TestPolicyRow[];
  readonly rule?: readonly TestPolicyRow[];
}

/** Stored records answered by lookup routine and key, in whatever order the owner asks. */
const recordsOf = (records: Stored) => {
  const lookups = new Map([
    ['find_policy_binding', records.binding],
    ['find_policy_binding_end', records.bindingEnd],
    ['find_policy_rule_retirement', records.retirement],
    ['find_policy_rule_revision', records.revision],
    ['find_policy_stable_rule', records.rule],
  ]);
  return {
    invoke: ({ name }: { readonly name: string }, [key]: readonly [TestPolicyRow]) =>
      Effect.succeed(
        (lookups.get(name) ?? [])
          .filter((row) => Object.entries(key).every(([column, value]) => column === 'lock' || row[column] === value))
          // The Revision lookup answers the latest matching Revision.
          .toSorted((left, right) => Number(right['revisionNumber'] ?? 0) - Number(left['revisionNumber'] ?? 0))
          .map(policyRoutineRow),
      ),
    scope: { legalEntityId, tenantId },
  } as unknown as ScopedTransactionExecutor;
};

it.effect('rejects an authorization scope that differs from the installed transaction scope', () =>
  Effect.gen(function* rejectsCrossScope() {
    const result = yield* assortmentAuthorizationCurrentForTransaction(recordsOf(liveRule)).assess({
      operationAt,
      scope: { ...scope, tenantId: '90000000-0000-4000-8000-000000000009' },
      target: revisionTarget,
    });
    expect(result).toEqual({ reason: 'local_currentness_unavailable', status: 'UNAVAILABLE' });
  }),
);

it.effect('proves a current self-contained stable Rule and ALL revision target', () =>
  Effect.gen(function* currentRule() {
    for (const target of [
      { kind: 'assortment_rule', mode: 'retire', stableRule: stableRuleTarget },
      revisionTarget,
    ] as const) {
      const result = yield* assortmentAuthorizationCurrentForTransaction(recordsOf(liveRule)).assess({
        operationAt,
        scope,
        target,
      });
      expect(result.status).toBe('CURRENT');
    }
  }),
);

it.effect('evaluates Rule retirement at the trusted operation time', () =>
  Effect.gen(function* retirementTime() {
    const futureRetirement = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[stableRule], [{ effectiveAt: futureAt }], [visibilityRevision]]),
    ).assess({
      operationAt,
      scope,
      target: {
        kind: 'assortment_rule',
        mode: 'retire',
        stableRule: stableRuleTarget,
      },
    });
    expect(futureRetirement.status).toBe('CURRENT');

    const effectiveRetirement = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[stableRule], [{ effectiveAt: futureAt }]]),
    ).assess({
      operationAt: afterFutureAt,
      scope,
      target: {
        kind: 'assortment_rule',
        mode: 'retire',
        stableRule: stableRuleTarget,
      },
    });
    expect(effectiveRetirement).toEqual({ reason: 'rule_retired', status: 'NOT_CURRENT' });

    const unavailable = yield* assortmentAuthorizationCurrentForTransaction(transaction([])).assess({
      operationAt,
      scope,
      target: {
        kind: 'assortment_rule',
        mode: 'retire',
        stableRule: stableRuleTarget,
      },
    });
    expect(unavailable).toEqual({ reason: 'local_currentness_unavailable', status: 'UNAVAILABLE' });
  }),
);

it.effect('keeps Catalog-dependent Rule targets unavailable without foreign Currentness', () =>
  Effect.gen(function* foreignSelector() {
    const result = yield* assortmentAuthorizationCurrentForTransaction(recordsOf(liveRule)).assess({
      operationAt,
      scope,
      target: { ...revisionTarget, selectorKind: 'PRODUCT' },
    });
    expect(result).toEqual({ reason: 'foreign_currentness_unavailable', status: 'UNAVAILABLE' });
  }),
);

it.effect('evaluates Boundary intervals and keeps live foreign references unavailable', () =>
  Effect.gen(function* boundaryEnd() {
    const boundary = {
      channelResourceId: 'channel-1',
      closedBoundaryId: 'boundary-1',
      effectiveFrom: at,
      legalEntityId,
      marketResourceId: null,
      purpose: 'PURCHASE',
      semanticFingerprint: 'b'.repeat(64),
      storefrontResourceId: null,
      subjectKind: 'COUNTERPARTY',
      subjectResourceId: 'counterparty-1',
      tenantId,
    };
    const target = {
      boundary: {
        moduleId: 'commerce.assortment',
        resourceId: 'boundary-1',
        resourceType: 'commerce.assortment.closed-assortment-boundary',
        tenantId,
      },
      kind: 'assortment_boundary',
      mode: 'end',
    } as const;
    const ended = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[boundary], [{ effectiveTo: futureAt }]]),
    ).assess({ operationAt, scope, target });
    expect(ended).toEqual({ reason: 'foreign_currentness_unavailable', status: 'UNAVAILABLE' });

    const effectiveEnd = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[boundary], [{ effectiveTo: futureAt }]]),
    ).assess({ operationAt: afterFutureAt, scope, target });
    expect(effectiveEnd).toEqual({ reason: 'resource_ended', status: 'NOT_CURRENT' });

    const notYetEffective = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[{ ...boundary, effectiveFrom: futureAt }], []]),
    ).assess({ operationAt, scope, target });
    expect(notYetEffective).toEqual({ reason: 'resource_not_yet_effective', status: 'NOT_CURRENT' });

    const startsAtInstant = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[{ ...boundary, effectiveFrom: futureAt }], []]),
    ).assess({ operationAt: afterFutureAt, scope, target });
    expect(startsAtInstant).toEqual({ reason: 'foreign_currentness_unavailable', status: 'UNAVAILABLE' });

    const active = yield* assortmentAuthorizationCurrentForTransaction(transaction([[boundary], []])).assess({
      operationAt,
      scope,
      target,
    });
    expect(active).toEqual({ reason: 'foreign_currentness_unavailable', status: 'UNAVAILABLE' });
  }),
);

const ownerInput = (
  target: AssortmentCurrentnessTarget | undefined,
  overrides: Partial<OwnerAuthorizationInput> = {},
): OwnerAuthorizationInput => {
  const request: OwnerAuthorizationInput = {
    capabilityKey: 'commerce.assortment.rule.revision.create',
    operation: 'action',
    operationAt,
    operationKey: 'commerce.assortment.rule.revision.create',
    owningModuleKey: 'commerce.assortment',
    scope,
    targets: [],
  };
  const ownerFacts = target === undefined ? {} : { ownerFacts: assortmentCurrentnessFacts(target) };
  return { ...request, ...ownerFacts, ...overrides };
};

const ruleRef = {
  moduleId: 'commerce.assortment',
  resourceId: 'stable-rule-1',
  resourceType: 'commerce.assortment.stable-rule',
} as const;
const revisionRef = {
  moduleId: 'commerce.assortment',
  resourceId: 'rule-revision-1',
  resourceType: 'commerce.assortment.rule-revision',
} as const;
const bindingRef = {
  moduleId: 'commerce.assortment',
  resourceId: 'binding-1',
  resourceType: 'commerce.assortment.applicability-binding',
} as const;
const boundaryRef = {
  moduleId: 'commerce.assortment',
  resourceId: 'boundary-1',
  resourceType: 'commerce.assortment.closed-assortment-boundary',
} as const;

it('round-trips every Current question through the owner facts the descriptor declares', () => {
  const targets: readonly AssortmentCurrentnessTarget[] = [
    { kind: 'assortment_configuration', resource: ruleRef },
    { kind: 'assortment_decision' },
    {
      kind: 'assortment_rule',
      mode: 'create',
      purpose: 'VISIBILITY',
      selectorKind: 'PRODUCT',
      selectorTargetId: 'product-1',
    },
    { kind: 'assortment_fixture', selectorKind: 'PRODUCT' },
    { kind: 'assortment_rule', mode: 'revision_create', purpose: 'PURCHASE', selectorKind: 'ALL', stableRule: ruleRef },
    { kind: 'assortment_rule', mode: 'retire', stableRule: ruleRef },
    { kind: 'assortment_binding', mode: 'create', reach: 'SHOP_WIDE', ruleRevision: revisionRef },
    { binding: bindingRef, kind: 'assortment_binding', mode: 'end' },
    { binding: bindingRef, kind: 'assortment_binding', mode: 'replace', reach: 'OTHER', ruleRevision: revisionRef },
    { kind: 'assortment_boundary', mode: 'create' },
    { boundary: boundaryRef, kind: 'assortment_boundary', mode: 'end' },
    { boundary: boundaryRef, kind: 'assortment_boundary', mode: 'replace' },
  ];
  for (const target of targets) {
    expect(assortmentCurrentnessTargetFromFacts(assortmentCurrentnessFacts(target))).toStrictEqual(target);
  }
});

it('never invents a Current question from incomplete or unknown owner facts', () => {
  expect(assortmentCurrentnessTargetFromFacts()).toBeUndefined();
  expect(assortmentCurrentnessTargetFromFacts({})).toBeUndefined();
  expect(assortmentCurrentnessTargetFromFacts({ 'assortment.currentness.kind': 'assortment_unknown' })).toBeUndefined();
  expect(
    assortmentCurrentnessTargetFromFacts({
      'assortment.currentness.kind': 'assortment_rule',
      'assortment.currentness.mode': 'retire',
    }),
  ).toBeUndefined();
  expect(
    assortmentCurrentnessTargetFromFacts({
      'assortment.currentness.kind': 'assortment_binding',
      'assortment.currentness.mode': 'replace',
      'assortment.currentness.recordId': bindingRef.resourceId,
      'assortment.currentness.recordModuleKey': bindingRef.moduleId,
      'assortment.currentness.recordType': bindingRef.resourceType,
    }),
  ).toBeUndefined();
});

it.effect('never allows an Assortment question that misses one of its facts', () =>
  Effect.gen(function* missingFacts() {
    const noReads = transaction([Effect.die(new Error('An unreadable question reads no owner state'))]);
    const complete: readonly (readonly [AssortmentCurrentnessTarget, string])[] = [
      [{ kind: 'assortment_rule', mode: 'create', purpose: 'VISIBILITY', selectorKind: 'ALL' }, 'purpose'],
      [{ kind: 'assortment_rule', mode: 'create', purpose: 'VISIBILITY', selectorKind: 'ALL' }, 'selectorKind'],
      [{ kind: 'assortment_binding', mode: 'create', reach: 'SHOP_WIDE', ruleRevision: revisionRef }, 'reach'],
    ];
    for (const [target, missing] of complete) {
      const ownerFacts = Object.fromEntries(
        Object.entries(assortmentCurrentnessFacts(target)).filter(([key]) => !key.endsWith(`.${missing}`)),
      );
      expect(assortmentCurrentnessTargetFromFacts(ownerFacts)).toBeUndefined();
      expect(yield* assortmentOwnerAuthorizationOverlay.authorize(noReads, ownerInput(undefined, { ownerFacts }))).toBe(
        'unavailable',
      );
    }
  }),
);

const configurationTarget = {
  kind: 'assortment_configuration',
  resource: stableRuleTarget,
} as const;

it.effect('allows the self-contained Rule commands and reads through the overlay', () =>
  Effect.gen(function* allowsOwnedCurrent() {
    const retireTarget = {
      kind: 'assortment_rule',
      mode: 'retire',
      stableRule: stableRuleTarget,
    } as const;
    for (const target of [retireTarget, revisionTarget, configurationTarget]) {
      expect(yield* assortmentOwnerAuthorizationOverlay.authorize(recordsOf(liveRule), ownerInput(target))).toBe(
        'allowed',
      );
    }
  }),
);

it.effect('uses Core operationAt for retired Rule denial and permits a not-yet-effective retirement', () =>
  Effect.gen(function* overlayTrustedTime() {
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([[stableRule], [{ effectiveAt: futureAt }], [visibilityRevision]]),
        ownerInput(revisionTarget),
      ),
    ).toBe('allowed');
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([[stableRule], [{ effectiveAt: futureAt }], [visibilityRevision]]),
        ownerInput(revisionTarget, { operationAt: afterFutureAt }),
      ),
    ).toBe('denied');
    expect(yield* assortmentOwnerAuthorizationOverlay.authorize(transaction([]), ownerInput(revisionTarget))).toBe(
      'unavailable',
    );
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([Effect.fail('owner persistence unavailable')]),
        ownerInput(revisionTarget),
      ),
    ).toBe('unavailable');
  }),
);

it.effect('denies known future or ended Boundary state without promoting live foreign state', () =>
  Effect.gen(function* overlayBoundaryTime() {
    const boundary = {
      channelResourceId: 'channel-1',
      closedBoundaryId: 'boundary-1',
      effectiveFrom: futureAt,
      legalEntityId,
      marketResourceId: null,
      purpose: 'PURCHASE',
      semanticFingerprint: 'b'.repeat(64),
      storefrontResourceId: null,
      subjectKind: 'COUNTERPARTY',
      subjectResourceId: 'counterparty-1',
      tenantId,
    };
    const target = {
      boundary: {
        moduleId: 'commerce.assortment',
        resourceId: 'boundary-1',
        resourceType: 'commerce.assortment.closed-assortment-boundary',
      },
      kind: 'assortment_boundary',
      mode: 'end',
    } as const;
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(transaction([[boundary], []]), ownerInput(target)),
    ).toBe('denied');
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([[{ ...boundary, effectiveFrom: at }], [{ effectiveTo: futureAt }]]),
        ownerInput(target, { operationAt: afterFutureAt }),
      ),
    ).toBe('denied');
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([[{ ...boundary, effectiveFrom: at }], []]),
        ownerInput(target),
      ),
    ).toBe('unavailable');
  }),
);

it.effect('rejects wrong owner or installed scope and preserves the existing no-Legal-Entity configuration guard', () =>
  Effect.gen(function* overlayScopeGuards() {
    const noReads = transaction([Effect.die(new Error('Scope guards must run before owner reads'))]);
    for (const overrides of [
      { owningModuleKey: 'commerce.catalog' },
      { scope: { ...scope, tenantId: '90000000-0000-4000-8000-000000000009' } },
      { scope: { ...scope, legalEntityId: '90000000-0000-4000-8000-000000000009' } },
    ]) {
      expect(yield* assortmentOwnerAuthorizationOverlay.authorize(noReads, ownerInput(revisionTarget, overrides))).toBe(
        'unavailable',
      );
    }
    const { legalEntityId: _legalEntityId, ...tenantScope } = scope;
    const tenantTransaction = { ...noReads, scope: { tenantId } } as ScopedTransactionExecutor;
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        tenantTransaction,
        ownerInput(configurationTarget, { scope: tenantScope }),
      ),
    ).toBe('unavailable');
  }),
);

const liveBinding = {
  applicabilityBindingId: 'binding-1',
  bindingKind: 'SHARED',
  channelResourceId: 'B2C',
  customerGroupResourceId: null,
  effectiveFrom: at,
  marketResourceId: null,
  ruleRevisionId: 'rule-revision-1',
  storefrontResourceId: null,
  subjectKind: null,
  subjectResourceId: null,
};
const groupBinding = { ...liveBinding, bindingKind: 'COMMERCE_CUSTOMER_GROUP', customerGroupResourceId: 'group-1' };
const subjectBinding = {
  ...liveBinding,
  bindingKind: 'SUBJECT',
  subjectKind: 'COUNTERPARTY',
  subjectResourceId: 'counterparty-1',
};
const productRevision = {
  ...visibilityRevision,
  selectorKind: 'PRODUCT',
  selectorTargetOwnerModuleId: 'commerce.catalog',
  selectorTargetResourceId: 'product-1',
  selectorTargetResourceType: 'commerce.catalog.product',
};
const categoryRevision = {
  ...productRevision,
  selectorKind: 'CATEGORY',
  selectorTargetResourceType: 'commerce.catalog.product-category',
};
const purchaseRevision = { ...visibilityRevision, purpose: 'PURCHASE' };

const stored = (overrides: Stored = {}): Stored => ({ ...liveRule, binding: [liveBinding], ...overrides });

const verdict = (target: AssortmentCurrentnessTarget, records: Stored, operation: 'action' | 'read' = 'action') =>
  assortmentOwnerAuthorizationOverlay.authorize(recordsOf(records), ownerInput(target, { operation }));

const createBindingTarget = {
  kind: 'assortment_binding',
  mode: 'create',
  reach: 'SHOP_WIDE',
  ruleRevision: revisionRef,
} as const;
const endBindingTarget = { binding: bindingRef, kind: 'assortment_binding', mode: 'end' } as const;
const replaceBindingTarget = {
  binding: bindingRef,
  kind: 'assortment_binding',
  mode: 'replace',
  reach: 'SHOP_WIDE',
  ruleRevision: revisionRef,
} as const;
const retireRuleTarget = { kind: 'assortment_rule', mode: 'retire', stableRule: ruleRef } as const;

/** The deployed overlay over a stand-in Catalog answer, recording which targets it was asked about. */
const ownerAnswering = (answer: 'allowed' | 'denied' | 'unavailable') => {
  const asked: AssortmentSelectorTarget[] = [];
  const overlay = OwnerAuthorizationOverlay.pipe(
    Effect.provide(
      assortmentOwnerAuthorizationOverlayLive.pipe(
        Layer.provide(
          Layer.succeed(AssortmentOwnerCurrentness, {
            checkFixture: () => Effect.die(new Error('No fixture is imported here')),
            checkSelectorTarget: (_scope, _operationAt, target) =>
              Effect.sync(() => {
                asked.push(target);
                return answer;
              }),
          }),
        ),
      ),
    ),
  );
  const verdictOf = (target: AssortmentCurrentnessTarget, records: Stored) =>
    overlay.pipe(
      Effect.flatMap((service) => service.authorize(recordsOf(records), ownerInput(target, { operation: 'action' }))),
    );
  return { asked, verdictOf };
};

const productSelector = { selectorKind: 'PRODUCT', selectorTargetId: 'product-1' } as const;
const categorySelector = { selectorKind: 'CATEGORY', selectorTargetId: 'category-1' } as const;
const createRuleTarget = {
  kind: 'assortment_rule',
  mode: 'create',
  purpose: 'VISIBILITY',
  selectorKind: 'ALL',
} as const;
const reviseRuleTarget = { ...revisionTarget, stableRule: ruleRef };
const retiredRule = stored({ retirement: [{ effectiveAt: at, stableRuleId: 'stable-rule-1' }] });
/** The latest stored Revision decides whether the Rule is a visibility Rule. */
const purchaseRule = stored({
  revision: [visibilityRevision, { ...purchaseRevision, revisionNumber: 2, ruleRevisionId: 'rule-revision-2' }],
});

it.effect('creates a VISIBILITY Rule for the whole shop on Assortment state alone', () =>
  Effect.gen(function* ruleCreation() {
    const owner = ownerAnswering('unavailable');
    expect(yield* owner.verdictOf(createRuleTarget, {})).toBe('allowed');
    expect(yield* verdict(createRuleTarget, {})).toBe('allowed');
    for (const selectorKind of ['VARIANT', 'PACKAGE_OPTION']) {
      const target = { ...createRuleTarget, selectorKind, selectorTargetId: 'target-1' };
      expect(yield* owner.verdictOf(target, {})).toBe('unavailable');
    }
    expect(yield* owner.verdictOf({ ...createRuleTarget, purpose: 'PURCHASE' }, {})).toBe('unavailable');
    expect(owner.asked).toEqual([]);
  }),
);

it.effect('publishes a Product or Category Rule only when Catalog proves the record', () =>
  Effect.gen(function* selectedRuleProof() {
    for (const selector of [productSelector, categorySelector]) {
      const commands = [
        [{ ...createRuleTarget, ...selector }, {}],
        [{ ...reviseRuleTarget, ...selector }, stored()],
      ] as const;
      for (const [target, records] of commands) {
        for (const answer of ['allowed', 'denied', 'unavailable'] as const) {
          const owner = ownerAnswering(answer);
          expect(yield* owner.verdictOf(target, records)).toBe(answer);
          expect(owner.asked).toEqual([{ kind: selector.selectorKind, targetId: selector.selectorTargetId }]);
        }
        // Without an installed owner check nothing proves the target.
        expect(yield* verdict(target, records)).toBe('unavailable');
      }
    }
  }),
);

it.effect('asks Catalog nothing about a command its own state already refuses', () =>
  Effect.gen(function* localChecksFirst() {
    const owner = ownerAnswering('allowed');
    const revise = { ...reviseRuleTarget, ...productSelector };
    const { selectorTargetId: _selectorTargetId, ...untargeted } = revise;
    const refused = [
      [{ ...createRuleTarget, ...productSelector, purpose: 'PURCHASE' }, {}, 'unavailable'],
      [{ ...createRuleTarget, selectorKind: 'PRODUCT' }, {}, 'unavailable'],
      [untargeted, stored(), 'unavailable'],
      [{ ...revise, purpose: 'PURCHASE' }, stored(), 'unavailable'],
      [revise, purchaseRule, 'unavailable'],
      [revise, stored({ rule: [] }), 'unavailable'],
      [revise, retiredRule, 'denied'],
    ] as const;
    for (const [target, records, expected] of refused) {
      expect(yield* owner.verdictOf(target, records)).toBe(expected);
    }
    expect(owner.asked).toEqual([]);
  }),
);

it.effect('revises and retires only a live VISIBILITY Rule', () =>
  Effect.gen(function* ruleRevisionAndRetirement() {
    expect(yield* verdict(reviseRuleTarget, stored())).toBe('allowed');
    expect(yield* verdict(retireRuleTarget, stored())).toBe('allowed');
    for (const selectorKind of ['VARIANT', 'PACKAGE_OPTION']) {
      expect(yield* verdict({ ...reviseRuleTarget, selectorKind }, stored())).toBe('unavailable');
    }
    expect(yield* verdict({ ...reviseRuleTarget, purpose: 'PURCHASE' }, stored())).toBe('unavailable');
    for (const target of [reviseRuleTarget, retireRuleTarget]) {
      expect(yield* verdict(target, purchaseRule)).toBe('unavailable');
      expect(yield* verdict(target, stored({ revision: [] }))).toBe('unavailable');
      expect(yield* verdict(target, stored({ rule: [] }))).toBe('unavailable');
      expect(yield* verdict(target, retiredRule)).toBe('denied');
    }
  }),
);

it.effect('binds only a VISIBILITY Revision of a staff selector to the whole shop', () =>
  Effect.gen(function* bindingCreation() {
    expect(yield* verdict(createBindingTarget, stored())).toBe('allowed');
    // Another audience, Channel, Market or Storefront, whatever the Revision.
    expect(yield* verdict({ ...createBindingTarget, reach: 'OTHER' }, stored())).toBe('unavailable');
    // The Rule command proved the target; one that vanished since is inert, so nothing is asked again.
    for (const revision of [productRevision, categoryRevision]) {
      expect(yield* verdict(createBindingTarget, stored({ revision: [revision] }))).toBe('allowed');
    }
    for (const revision of [purchaseRevision, { ...productRevision, selectorKind: 'VARIANT' }]) {
      expect(yield* verdict(createBindingTarget, stored({ revision: [revision] }))).toBe('unavailable');
    }
    expect(yield* verdict(createBindingTarget, stored({ revision: [] }))).toBe('unavailable');
  }),
);

it.effect('ends every live SHARED VISIBILITY Binding from the stored records alone', () =>
  Effect.gen(function* bindingEnd() {
    // Revocation needs no scope or selector proof: a narrowed or legacy-spelled Binding can still be ended.
    for (const records of [
      stored(),
      stored({ binding: [{ ...liveBinding, channelResourceId: 'b2c', storefrontResourceId: 'not-a-uuid' }] }),
      stored({ revision: [{ ...productRevision, selectorTargetOwnerModuleId: null }] }),
      stored({ revision: [categoryRevision] }),
      stored({ bindingEnd: [{ applicabilityBindingId: 'binding-1', effectiveAt: futureAt }] }),
    ]) {
      expect(yield* verdict(endBindingTarget, records)).toBe('allowed');
    }
    for (const records of [
      stored({ binding: [groupBinding] }),
      stored({ binding: [subjectBinding] }),
      stored({ revision: [purchaseRevision] }),
      stored({ revision: [] }),
      stored({ binding: [] }),
    ]) {
      expect(yield* verdict(endBindingTarget, records)).toBe('unavailable');
    }
    for (const records of [
      stored({ binding: [{ ...liveBinding, effectiveFrom: futureAt }] }),
      stored({ bindingEnd: [{ applicabilityBindingId: 'binding-1', effectiveAt: at }] }),
    ]) {
      expect(yield* verdict(endBindingTarget, records)).toBe('denied');
    }
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([Effect.fail('owner persistence unavailable')]),
        ownerInput(endBindingTarget),
      ),
    ).toBe('unavailable');
  }),
);

it.effect('requires both ends of a Replacement to be Current', () =>
  Effect.gen(function* replacementConjunction() {
    expect(yield* verdict(replaceBindingTarget, stored())).toBe('allowed');
    expect(yield* verdict({ ...replaceBindingTarget, reach: 'OTHER' }, stored())).toBe('unavailable');
    expect(yield* verdict(replaceBindingTarget, stored({ binding: [groupBinding] }))).toBe('unavailable');
    expect(
      yield* verdict(
        { ...replaceBindingTarget, ruleRevision: { ...revisionRef, resourceId: 'rule-revision-2' } },
        stored({ revision: [visibilityRevision, { ...productRevision, ruleRevisionId: 'rule-revision-2' }] }),
      ),
    ).toBe('allowed');
    expect(
      yield* verdict(
        replaceBindingTarget,
        stored({ bindingEnd: [{ applicabilityBindingId: 'binding-1', effectiveAt: at }] }),
      ),
    ).toBe('denied');
  }),
);

it.effect('reads back only VISIBILITY Rules, Revisions and SHARED Bindings', () =>
  Effect.gen(function* configurationReads() {
    const read = (resource: typeof ruleRef | typeof revisionRef | typeof bindingRef, records: Stored) =>
      verdict({ kind: 'assortment_configuration', resource }, records, 'read');
    for (const resource of [ruleRef, revisionRef, bindingRef]) {
      expect(yield* read(resource, stored())).toBe('allowed');
      expect(yield* read(resource, stored({ revision: [purchaseRevision] }))).toBe('unavailable');
    }
    for (const revision of [productRevision, categoryRevision]) {
      expect(yield* read(revisionRef, stored({ revision: [revision] }))).toBe('allowed');
      expect(yield* read(bindingRef, stored({ revision: [revision] }))).toBe('allowed');
    }
    expect(yield* read(bindingRef, stored({ binding: [groupBinding] }))).toBe('unavailable');
    expect(yield* read(bindingRef, stored({ binding: [subjectBinding] }))).toBe('unavailable');
    expect(
      yield* read(bindingRef, stored({ bindingEnd: [{ applicabilityBindingId: 'binding-1', effectiveAt: at }] })),
    ).toBe('denied');
    // A selector stored without its Catalog owner cannot be answered.
    expect(
      yield* read(revisionRef, stored({ revision: [{ ...productRevision, selectorTargetOwnerModuleId: null }] })),
    ).toBe('unavailable');
  }),
);

it.effect('keeps the fixture, decision and Boundary creation questions unavailable', () =>
  Effect.gen(function* unresolvedOwnerTargets() {
    const targets: readonly AssortmentCurrentnessTarget[] = [
      { kind: 'assortment_fixture', selectorKind: 'PRODUCT' },
      { kind: 'assortment_decision' },
      { kind: 'assortment_boundary', mode: 'create' },
    ];
    for (const target of targets) {
      expect(yield* verdict(target, stored())).toBe('unavailable');
    }
  }),
);

it.effect('leaves owner-neutral operations to the gate and fails closed on an unplaceable owner target', () =>
  Effect.gen(function* neutralFallback() {
    const noReads = transaction([Effect.die(new Error('Owner-neutral operations must not query Assortment state'))]);
    const neutral = ownerInput(undefined, { owningModuleKey: 'core.modules' });
    expect(yield* assortmentOwnerAuthorizationOverlay.authorize(noReads, neutral)).toBe(
      yield* failClosedOwnerAuthorizationOverlay.authorize(noReads, neutral),
    );
    expect(yield* assortmentOwnerAuthorizationOverlay.authorize(noReads, neutral)).toBe('allowed');
    // A leftover owner-held target the owner cannot place keeps Core's fail-closed default.
    const leftover = ownerInput(undefined, {
      targets: [
        {
          kind: 'owner_permission',
          target: historicalOwnerTarget('counterparty.read', {
            counterpartyId: 'counterparty-1',
            kind: 'counterparty',
            legalEntityId,
            tenantId,
          }),
        },
      ],
    });
    expect(yield* assortmentOwnerAuthorizationOverlay.authorize(noReads, leftover)).toBe('unavailable');
  }),
);

class InstalledOwnerRuntime extends Context.Service<InstalledOwnerRuntime, OwnerAuthorizationOverlayService>()(
  'assortment.tests/InstalledOwnerRuntime',
) {}

it.effect('installs the real owner overlay through the production read and action layer provision seam', () =>
  Effect.gen(function* productionOverlayProvision() {
    for (const operation of ['read', 'action'] as const) {
      const runtime = Layer.effect(
        InstalledOwnerRuntime,
        Effect.serviceOption(OwnerAuthorizationOverlay).pipe(
          Effect.map(Option.getOrElse(() => failClosedOwnerAuthorizationOverlay)),
        ),
      );
      const omitted = yield* InstalledOwnerRuntime.pipe(Effect.provide(runtime));
      // Without the owner adapter Core's own fail-closed default answers, and the Assortment rule is
      // the only owner-held state this module had: no adapter means no Assortment Current question.
      expect(yield* omitted.authorize(recordsOf(liveRule), ownerInput(revisionTarget, { operation }))).toBe('allowed');
      const installed = yield* InstalledOwnerRuntime.pipe(
        Effect.provide(withAssortmentOwnerAuthorizationOverlay(runtime)),
      );
      expect(yield* installed.authorize(recordsOf(liveRule), ownerInput(revisionTarget, { operation }))).toBe(
        'allowed',
      );
      expect(yield* installed.authorize(transaction([]), ownerInput(revisionTarget, { operation }))).toBe(
        'unavailable',
      );
    }
  }),
);

it.effect('asks Catalog from the overlay the deployment composes', () =>
  Effect.gen(function* composedSelectorProof() {
    const targetId = '40000000-0000-4000-8000-000000000001';
    const asked = relayingScope({ ...scope, authBindingId: '50000000-0000-4000-8000-000000000001' });
    const installed = yield* InstalledOwnerRuntime.pipe(
      Effect.provide(
        withAssortmentOwnerAuthorizationOverlay(
          Layer.effect(
            InstalledOwnerRuntime,
            Effect.serviceOption(OwnerAuthorizationOverlay).pipe(
              Effect.map(Option.getOrElse(() => failClosedOwnerAuthorizationOverlay)),
            ),
          ),
        ),
      ),
    );
    const asks = [
      ['PRODUCT', productReadPath],
      ['CATEGORY', categoryReadPath],
    ] as const;
    const answers = [
      [new Set<string>(), 'allowed'],
      [new Set([targetId]), 'denied'],
    ] as const;
    for (const [selectorKind, path] of asks) {
      for (const [absent, expected] of answers) {
        const network = selectorOwnerNetwork(() => ({ absent, tenantId }));
        const target = { ...createRuleTarget, selectorKind, selectorTargetId: targetId };
        const proved = network.over(installed.authorize(recordsOf({}), ownerInput(target, { scope: asked })));
        expect(yield* proved).toBe(expected);
        expect(network.calls.at(-1)?.path).toBe(path);
      }
    }
  }),
);
