import { failClosedOwnerAuthorizationOverlay, OwnerAuthorizationOverlay } from '@app/core-runtime';
import type {
  OperationalScope,
  OwnerAuthorizationInput,
  OwnerAuthorizationOverlayService,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { withAssortmentOwnerAuthorizationOverlay } from '../../api/index.ts';
import {
  AssortmentFixtureOwnerCurrentness,
  assortmentOwnerAuthorizationOverlayLive,
  assortmentAuthorizationCurrentForTransaction,
  assortmentOwnerAuthorizationOverlay,
  BOUNDARY_SUBJECT_UNPROVABLE_REASON,
  PRODUCT_NOT_ACTIVE_REASON,
} from '../../src/services/assortment-currentness.ts';
import {
  assortmentCurrentnessFacts,
  assortmentCurrentnessTargetFromFacts,
} from '../../src/services/assortment-currentness-target.ts';
import type { AssortmentCurrentnessTarget } from '../../src/services/assortment-currentness-target.ts';
import { historicalOwnerTarget } from '../../../../packages/core-runtime/tests/support/historical-owner-targets.ts';

import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
  CreateRuleRevisionPayloadSchema,
  ReplaceApplicabilityBindingPayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import {
  createBindingCurrentnessTarget,
  createRuleCurrentnessTarget,
  createRuleRevisionCurrentnessTarget,
  replaceBindingCurrentnessTarget,
} from '../../src/actions/policy-administration-support.ts';
import { AssortmentProposedOwnerCurrentness } from '../../src/services/assortment-proposed-owner-currentness.ts';
import type { ProposedCounterpartyCurrentness } from '../../src/services/assortment-proposed-owner-currentness.ts';
import { CreateClosedAssortmentBoundaryPayloadSchema } from '../../shared/actions/boundary-administration.ts';
import { createBoundaryCurrentnessTarget } from '../../src/actions/boundary-administration-support.ts';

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
  purpose: 'PURCHASE',
  selectorKind: 'ALL',
  stableRule: stableRuleTarget,
} as const;

type QueryRows = readonly object[] | Effect.Effect<readonly object[], string>;

const query = (rows: QueryRows) => {
  const effect = Effect.isEffect(rows) ? rows : Effect.succeed(rows);
  const chain = () => effect;
  return Object.assign(effect, { from: chain, limit: chain, where: chain });
};
const transaction = (selects: readonly QueryRows[]) => {
  let index = 0;
  return {
    scope: { legalEntityId, tenantId },
    select: () => {
      const current = index;
      index += 1;
      return query(selects[current] ?? []);
    },
  } as unknown as ScopedTransactionExecutor;
};

it.effect('rejects an authorization scope that differs from the installed transaction scope', () =>
  Effect.gen(function* rejectsCrossScope() {
    const result = yield* assortmentAuthorizationCurrentForTransaction(transaction([[stableRule], []])).assess({
      operationAt,
      scope: { ...scope, tenantId: '90000000-0000-4000-8000-000000000009' },
      target: revisionTarget,
    });
    expect(result).toEqual({ reason: 'local_currentness_unavailable', status: 'UNAVAILABLE' });
  }),
);

it.effect('proves a current self-contained stable Rule and ALL revision target', () =>
  Effect.gen(function* currentRule() {
    const service = assortmentAuthorizationCurrentForTransaction(transaction([[stableRule], []]));
    const result = yield* service.assess({
      operationAt,
      scope,
      target: {
        kind: 'assortment_rule',
        mode: 'retire',
        stableRule: stableRuleTarget,
      },
    });
    expect(result.status).toBe('CURRENT');

    const revision = yield* assortmentAuthorizationCurrentForTransaction(transaction([[stableRule], []])).assess({
      operationAt,
      scope,
      target: revisionTarget,
    });
    expect(revision.status).toBe('CURRENT');
  }),
);

it.effect('evaluates Rule retirement at the trusted operation time', () =>
  Effect.gen(function* retirementTime() {
    const futureRetirement = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[stableRule], [{ retiredAt: futureAt }]]),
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
      transaction([[stableRule], [{ retiredAt: futureAt }]]),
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
    const result = yield* assortmentAuthorizationCurrentForTransaction(transaction([[stableRule], []])).assess({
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

it.effect('evaluates Binding intervals while preserving foreign failure for active rows', () =>
  Effect.gen(function* bindingEnd() {
    const binding = {
      applicabilityBindingId: 'binding-1',
      bindingKind: 'SHARED',
      channelResourceId: 'channel-1',
      customerGroupResourceId: null,
      effectiveFrom: at,
      legalEntityId,
      marketResourceId: null,
      ruleRevisionId: 'rule-revision-1',
      storefrontResourceId: null,
      subjectKind: null,
      subjectResourceId: null,
      tenantId,
    };
    const revision = {
      effect: 'ALLOW',
      purpose: 'PURCHASE',
      recordedAt: at,
      revisionNumber: 1,
      ruleRevisionId: 'rule-revision-1',
      selectorKind: 'ALL',
      semanticFingerprint: 'a'.repeat(64),
      tenantId,
    };
    const target = {
      binding: {
        moduleId: 'commerce.assortment',
        resourceId: 'binding-1',
        resourceType: 'commerce.assortment.applicability-binding',
        tenantId,
      },
      kind: 'assortment_binding',
      mode: 'end',
    } as const;
    const ended = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[binding], [revision], [{ effectiveTo: futureAt }]]),
    ).assess({ operationAt, scope, target });
    expect(ended).toEqual({ reason: 'foreign_currentness_unavailable', status: 'UNAVAILABLE' });

    const effectiveEnd = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[binding], [revision], [{ effectiveTo: futureAt }]]),
    ).assess({ operationAt: afterFutureAt, scope, target });
    expect(effectiveEnd).toEqual({ reason: 'resource_ended', status: 'NOT_CURRENT' });

    const notYetEffective = yield* assortmentAuthorizationCurrentForTransaction(
      transaction([[{ ...binding, effectiveFrom: futureAt }], [revision], []]),
    ).assess({ operationAt, scope, target });
    expect(notYetEffective).toEqual({ reason: 'resource_not_yet_effective', status: 'NOT_CURRENT' });

    const active = yield* assortmentAuthorizationCurrentForTransaction(transaction([[binding], [revision], []])).assess(
      { operationAt, scope, target },
    );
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
    { kind: 'assortment_rule', mode: 'create', selectorKind: 'PRODUCT' },
    { kind: 'assortment_fixture', selectorKind: 'PRODUCT' },
    { kind: 'assortment_rule', mode: 'revision_create', selectorKind: 'ALL', stableRule: ruleRef },
    { kind: 'assortment_rule', mode: 'retire', stableRule: ruleRef },
    { kind: 'assortment_binding', mode: 'create', ruleRevision: revisionRef },
    { binding: bindingRef, kind: 'assortment_binding', mode: 'end' },
    { binding: bindingRef, kind: 'assortment_binding', mode: 'replace', ruleRevision: revisionRef },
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

const configurationTarget = {
  kind: 'assortment_configuration',
  resource: stableRuleTarget,
} as const;
const allRevision = {
  effect: 'ALLOW',
  purpose: 'PURCHASE',
  recordedAt: at,
  revisionNumber: 1,
  ruleRevisionId: 'rule-revision-1',
  selectorKind: 'ALL',
  semanticFingerprint: 'a'.repeat(64),
  tenantId,
};

it.effect('allows only currently provable local Rule and ALL Revision targets through the overlay', () =>
  Effect.gen(function* allowsOwnedCurrent() {
    const retireTarget = {
      kind: 'assortment_rule',
      mode: 'retire',
      stableRule: stableRuleTarget,
    } as const;
    for (const target of [retireTarget, revisionTarget, configurationTarget]) {
      expect(
        yield* assortmentOwnerAuthorizationOverlay.authorize(transaction([[stableRule], []]), ownerInput(target)),
      ).toBe('allowed');
    }
    const revisionConfiguration = {
      ...configurationTarget,
      resource: {
        moduleId: 'commerce.assortment',
        resourceId: 'rule-revision-1',
        resourceType: 'commerce.assortment.rule-revision',
      },
    } as const;
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([[allRevision]]),
        ownerInput(revisionConfiguration, { operation: 'read' }),
      ),
    ).toBe('allowed');
  }),
);

it.effect('uses Core operationAt for retired Rule denial and permits a not-yet-effective retirement', () =>
  Effect.gen(function* overlayTrustedTime() {
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([[stableRule], [{ retiredAt: futureAt }]]),
        ownerInput(revisionTarget),
      ),
    ).toBe('allowed');
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([[stableRule], [{ retiredAt: futureAt }]]),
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

it.effect('keeps live Binding state unavailable even when its Revision is self-contained', () =>
  Effect.gen(function* liveBindingNeedsForeignCurrentness() {
    const binding = {
      applicabilityBindingId: 'binding-1',
      bindingKind: 'SHARED',
      channelResourceId: 'channel-1',
      customerGroupResourceId: null,
      effectiveFrom: at,
      legalEntityId,
      marketResourceId: null,
      ruleRevisionId: 'rule-revision-1',
      storefrontResourceId: null,
      subjectKind: null,
      subjectResourceId: null,
      tenantId,
    };
    const target = {
      binding: {
        moduleId: 'commerce.assortment',
        resourceId: 'binding-1',
        resourceType: 'commerce.assortment.applicability-binding',
        tenantId,
      },
      kind: 'assortment_binding',
      mode: 'end',
    } as const;
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([[binding], [allRevision], []]),
        ownerInput(target),
      ),
    ).toBe('unavailable');
  }),
);

it.effect('keeps proposed creation, Catalog-dependent and decision questions unavailable', () =>
  Effect.gen(function* unresolvedOwnerTargets() {
    const targets: readonly AssortmentCurrentnessTarget[] = [
      { kind: 'assortment_rule', mode: 'create', selectorKind: 'ALL' },
      { kind: 'assortment_fixture', selectorKind: 'PRODUCT' },
      { ...revisionTarget, selectorKind: 'PRODUCT' },
      { kind: 'assortment_decision' },
      { kind: 'assortment_boundary', mode: 'create' },
    ];
    for (const target of targets) {
      expect(
        yield* assortmentOwnerAuthorizationOverlay.authorize(transaction([[stableRule], []]), ownerInput(target)),
      ).toBe('unavailable');
    }
    // A Revision whose selector is Catalog-dependent proves no Current meaning for this owner yet.
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([
          [
            {
              ...allRevision,
              selectorKind: 'PRODUCT',
              selectorTargetOwnerModuleId: 'commerce.catalog',
              selectorTargetResourceId: 'product-1',
              selectorTargetResourceType: 'catalog.product',
            },
          ],
        ]),
        ownerInput({
          ...configurationTarget,
          resource: {
            moduleId: 'commerce.assortment',
            resourceId: 'rule-revision-1',
            resourceType: 'commerce.assortment.rule-revision',
          },
        }),
      ),
    ).toBe('unavailable');
  }),
);

it.effect('requires both ends of a Replacement to be Current', () =>
  Effect.gen(function* replacementConjunction() {
    const binding = {
      applicabilityBindingId: 'binding-1',
      bindingKind: 'SHARED',
      channelResourceId: 'channel-1',
      customerGroupResourceId: null,
      effectiveFrom: at,
      legalEntityId,
      marketResourceId: null,
      ruleRevisionId: 'rule-revision-1',
      storefrontResourceId: null,
      subjectKind: null,
      subjectResourceId: null,
      tenantId,
    };
    const replacement = {
      binding: {
        moduleId: 'commerce.assortment',
        resourceId: 'binding-1',
        resourceType: 'commerce.assortment.applicability-binding',
      },
      kind: 'assortment_binding',
      mode: 'replace',
      ruleRevision: {
        moduleId: 'commerce.assortment',
        resourceId: 'rule-revision-1',
        resourceType: 'commerce.assortment.rule-revision',
      },
    } as const;
    // The live Binding itself carries foreign references, so the replacement stays unavailable even
    // though its own Revision target cannot be proven either: one unprovable end is never ignored.
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([[binding], [allRevision], []]),
        ownerInput(replacement),
      ),
    ).toBe('unavailable');
    expect(
      yield* assortmentOwnerAuthorizationOverlay.authorize(
        transaction([Effect.fail('owner persistence unavailable')]),
        ownerInput(replacement),
      ),
    ).toBe('unavailable');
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
      const omitted = Context.get(yield* Layer.build(runtime), InstalledOwnerRuntime);
      // Without the owner adapter Core's own fail-closed default answers, and the Assortment rule is
      // the only owner-held state this module had: no adapter means no Assortment Current question.
      expect(yield* omitted.authorize(transaction([[stableRule], []]), ownerInput(revisionTarget, { operation }))).toBe(
        'allowed',
      );
      const installed = Context.get(
        yield* Layer.build(withAssortmentOwnerAuthorizationOverlay(runtime)),
        InstalledOwnerRuntime,
      );
      expect(
        yield* installed.authorize(transaction([[stableRule], []]), ownerInput(revisionTarget, { operation })),
      ).toBe('allowed');
      expect(yield* installed.authorize(transaction([]), ownerInput(revisionTarget, { operation }))).toBe(
        'unavailable',
      );
    }
  }),
);

const proposedProduct = {
  moduleId: 'commerce.catalog',
  resourceId: '50000000-0000-4000-8000-000000000001',
  resourceType: 'commerce.catalog.product',
  tenantId,
};
const currentProfileId = '50000000-0000-4000-8000-000000000003';
const proposedOwner = Layer.provide(
  assortmentOwnerAuthorizationOverlayLive,
  Layer.merge(
    Layer.succeed(AssortmentFixtureOwnerCurrentness, {
      check: () => Effect.die('ordinary authorization used the fixture path'),
    }),
    Layer.succeed(AssortmentProposedOwnerCurrentness, {
      bindingScope: (_, __, binding) =>
        Effect.succeed(
          (binding.audience.kind === 'SHARED' ||
            (binding.audience.kind === 'SUBJECT' &&
              binding.audience.subject.kind === 'RETAIL_CUSTOMER_PROFILE' &&
              binding.audience.subject.profileRef.resourceId === currentProfileId)) &&
            binding.commercialScope.commerceMarketRef !== undefined &&
            binding.commercialScope.storefrontRef !== undefined,
        ),
      counterparty: () => Effect.die('a Rule or Binding asked Party Registry'),
      product: (boundScope, atTime, product) =>
        Effect.succeed(
          boundScope.tenantId === tenantId &&
            DateTime.Order(atTime, operationAt) === 0 &&
            product.resourceId === proposedProduct.resourceId &&
            product.tenantId === tenantId
            ? ('current' as const)
            : ('unavailable' as const),
        ),
    }),
  ),
);

it.effect('requires the exact fingerprinted ordinary Product proposal and matching owner Current result', () =>
  Effect.gen(function* exactProductProposal() {
    const { legalEntityId: _, ...tenantScope } = scope;
    const overlay = Context.get(yield* Layer.build(proposedOwner), OwnerAuthorizationOverlay);
    const payload = yield* Schema.decodeUnknownEffect(CreateRulePayloadSchema)({
      effect: 'ALLOW',
      provenanceRef: 'source',
      purpose: 'VISIBILITY',
      reason: 'publish',
      selector: { kind: 'PRODUCT', productRef: proposedProduct },
      stableCode: 'test-current',
    });
    const target = createRuleCurrentnessTarget(payload, tenantScope);
    const request = ownerInput(target, { operationKey: 'commerce.assortment.create-rule', scope: tenantScope });
    const scopedTransaction = { ...transaction([]), scope: tenantScope };
    expect(yield* overlay.authorize(scopedTransaction, request)).toBe('allowed');
    expect(
      yield* overlay.authorize(scopedTransaction, {
        ...request,
        operationKey: 'commerce.assortment.create-rule-revision',
      }),
    ).toBe('unavailable');
    expect(
      yield* overlay.authorize(scopedTransaction, {
        ...request,
        ownerFacts: { ...request.ownerFacts, 'assortment.currentness.proposedFingerprint': 'stale' },
      }),
    ).toBe('unavailable');
    const foreignScope = { ...tenantScope, tenantId: '60000000-0000-4000-8000-000000000001' };
    expect(
      yield* overlay.authorize({ ...scopedTransaction, scope: foreignScope }, { ...request, scope: foreignScope }),
    ).toBe('unavailable');
  }),
);

const notActiveOwner = Layer.provide(
  assortmentOwnerAuthorizationOverlayLive,
  Layer.merge(
    Layer.succeed(AssortmentFixtureOwnerCurrentness, {
      check: () => Effect.die('ordinary authorization used the fixture path'),
    }),
    Layer.succeed(AssortmentProposedOwnerCurrentness, {
      bindingScope: () => Effect.succeed(true),
      counterparty: () => Effect.die('a Rule asked Party Registry'),
      product: () => Effect.succeed('not_active' as const),
    }),
  ),
);

it.effect('refuses a Rule for a Product Catalog does not hold as ACTIVE, with the reason, never as unavailable', () =>
  Effect.gen(function* productNotActive() {
    const { legalEntityId: _, ...tenantScope } = scope;
    const overlay = Context.get(yield* Layer.build(notActiveOwner), OwnerAuthorizationOverlay);
    const payload = yield* Schema.decodeUnknownEffect(CreateRulePayloadSchema)({
      effect: 'ALLOW',
      provenanceRef: 'source',
      purpose: 'VISIBILITY',
      reason: 'publish',
      selector: { kind: 'PRODUCT', productRef: proposedProduct },
      stableCode: 'test-inactive',
    });
    const target = createRuleCurrentnessTarget(payload, tenantScope);
    const request = ownerInput(target, { operationKey: 'commerce.assortment.create-rule', scope: tenantScope });
    expect(yield* overlay.authorize({ ...transaction([]), scope: tenantScope }, request)).toEqual({
      decision: 'denied',
      reasons: [PRODUCT_NOT_ACTIVE_REASON],
    });
  }),
);

const retailScope = {
  channelRef: {
    moduleId: 'commerce.channel',
    resourceId: 'B2C',
    resourceType: 'commerce.channel.channel',
    tenantId,
  },
  commerceMarketRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: '50000000-0000-4000-8000-000000000001',
    resourceType: 'commerce.market-catalog.market',
    tenantId,
  },
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  storefrontRef: {
    moduleId: 'commerce.storefront-registry',
    resourceId: '70000000-0000-4000-8000-000000000001',
    resourceType: 'commerce.storefront-registry.storefront-application',
    tenantId,
  },
};

it.effect('requires the exact unretired local revision and its stored Current Product before binding', () =>
  Effect.gen(function* exactBindingProposal() {
    const overlay = Context.get(yield* Layer.build(proposedOwner), OwnerAuthorizationOverlay);
    const proposal = yield* Schema.decodeUnknownEffect(CreateApplicabilityBindingPayloadSchema)({
      audience: { kind: 'SHARED' },
      commercialScope: retailScope,
      effectiveFrom: '2021-01-01T00:00:00.000Z',
      provenanceRef: 'source',
      reason: 'publish',
      ruleRevisionRef: { ownerModuleId: 'commerce.assortment', revision: '1', sourceRef: { ...revisionRef, tenantId } },
    });
    const request = ownerInput(createBindingCurrentnessTarget(proposal, scope), {
      operationKey: 'commerce.assortment.create-applicability-binding',
    });
    const row = {
      purpose: 'VISIBILITY',
      recordedAt: at,
      revisionNumber: 1,
      ruleRevisionId: revisionRef.resourceId,
      selectorKind: 'PRODUCT',
      selectorTargetOwnerModuleId: proposedProduct.moduleId,
      selectorTargetResourceId: proposedProduct.resourceId,
      selectorTargetResourceType: proposedProduct.resourceType,
      stableRuleId: 'stable-rule-1',
    };
    expect(yield* overlay.authorize(transaction([[row], []]), request)).toBe('allowed');
    expect(yield* overlay.authorize(transaction([[{ ...row, revisionNumber: 2 }], []]), request)).toBe('unavailable');
    expect(yield* overlay.authorize(transaction([[row], [{ effectiveAt: at }]]), request)).toBe('unavailable');
    expect(yield* overlay.authorize(transaction([[{ ...row, selectorTargetResourceId: 'other' }], []]), request)).toBe(
      'unavailable',
    );
  }),
);

const boundaryCounterparty = {
  moduleId: 'party.registry',
  resourceId: '50000000-0000-4000-8000-000000000009',
  resourceType: 'party.registry.counterparty',
  tenantId,
};
const boundaryOwner = (counterparty: ProposedCounterpartyCurrentness, productActive = true) =>
  Layer.provide(
    assortmentOwnerAuthorizationOverlayLive,
    Layer.merge(
      Layer.succeed(AssortmentFixtureOwnerCurrentness, {
        check: () => Effect.die('a Boundary used the fixture path'),
      }),
      Layer.succeed(AssortmentProposedOwnerCurrentness, {
        bindingScope: () => Effect.die('a Boundary asked for a Binding scope'),
        counterparty: (boundScope, ref) =>
          Effect.succeed(
            boundScope.legalEntityId === legalEntityId && ref.resourceId === boundaryCounterparty.resourceId
              ? counterparty
              : { status: 'unavailable' as const },
          ),
        product: (_, atTime, product) => {
          if (DateTime.Order(atTime, operationAt) !== 0 || product.resourceId !== proposedProduct.resourceId) {
            return Effect.succeed('unavailable' as const);
          }
          return Effect.succeed(productActive ? ('current' as const) : ('not_active' as const));
        },
      }),
    ),
  );
const boundaryRequest = (overrides: Partial<typeof CreateClosedAssortmentBoundaryPayloadSchema.Encoded> = {}) =>
  Effect.gen(function* proposedBoundary() {
    const payload = yield* Schema.decodeUnknownEffect(CreateClosedAssortmentBoundaryPayloadSchema)({
      admissionSet: { entries: [{ kind: 'PRODUCT', productRef: proposedProduct }] },
      commercialScope: {
        channelRef: {
          moduleId: 'commerce.channel',
          resourceId: 'B2B',
          resourceType: 'commerce.channel.channel',
          tenantId,
        },
        sellingLegalEntityRef: {
          moduleId: 'core.identity',
          resourceId: legalEntityId,
          resourceType: 'core.identity.legal-entity',
          tenantId,
        },
      },
      decisionPurpose: 'VISIBILITY',
      effectiveFrom: '2026-01-01T00:00:00.000Z',
      provenanceRef: 'source',
      reason: 'contract assortment',
      subject: { counterpartyRef: boundaryCounterparty, kind: 'COUNTERPARTY' },
      ...overrides,
    });
    return ownerInput(createBoundaryCurrentnessTarget(payload, scope), {
      operationKey: 'commerce.assortment.create-closed-assortment-boundary',
    });
  });

it.effect('admits a Boundary whose Counterparty Party Registry proves Current and whose Products are ACTIVE', () =>
  Effect.gen(function* currentBoundary() {
    const overlay = Context.get(yield* Layer.build(boundaryOwner({ status: 'current' })), OwnerAuthorizationOverlay);
    const request = yield* boundaryRequest();
    expect(yield* overlay.authorize(transaction([]), request)).toBe('allowed');
    // Without the fingerprinted proposal there is nothing for the owners to prove.
    expect(
      yield* overlay.authorize(transaction([]), {
        ...request,
        ownerFacts: { ...request.ownerFacts, 'assortment.currentness.proposedFingerprint': 'stale' },
      }),
    ).toBe('unavailable');
  }),
);

it.effect('refuses a Boundary whose Counterparty is not Current with its reason, never as unavailable', () =>
  Effect.gen(function* notCurrentBoundary() {
    const overlay = Context.get(
      yield* Layer.build(boundaryOwner({ reason: 'PARTY_ARCHIVED', status: 'not_current' })),
      OwnerAuthorizationOverlay,
    );
    expect(yield* overlay.authorize(transaction([]), yield* boundaryRequest())).toEqual({
      decision: 'denied',
      reasons: ['deny.owner.boundary_counterparty_party_archived'],
    });
  }),
);

it.effect('refuses a Boundary for a Counterparty of another company, which Party Registry answers NOT_FOUND', () =>
  Effect.gen(function* foreignBoundary() {
    const overlay = Context.get(
      yield* Layer.build(boundaryOwner({ reason: 'NOT_FOUND', status: 'not_current' })),
      OwnerAuthorizationOverlay,
    );
    expect(yield* overlay.authorize(transaction([]), yield* boundaryRequest())).toEqual({
      decision: 'denied',
      reasons: ['deny.owner.boundary_counterparty_not_found'],
    });
  }),
);

it.effect('refuses a Boundary admitting a Product that is not ACTIVE', () =>
  Effect.gen(function* inactiveProductBoundary() {
    const overlay = Context.get(
      yield* Layer.build(boundaryOwner({ status: 'current' }, false)),
      OwnerAuthorizationOverlay,
    );
    expect(yield* overlay.authorize(transaction([]), yield* boundaryRequest())).toEqual({
      decision: 'denied',
      reasons: [PRODUCT_NOT_ACTIVE_REASON],
    });
  }),
);

it.effect('keeps a Boundary unavailable while an owner cannot answer or publishes nothing for what it names', () =>
  Effect.gen(function* unprovenBoundary() {
    const overlay = Context.get(yield* Layer.build(boundaryOwner({ status: 'current' })), OwnerAuthorizationOverlay);
    const category = {
      categoryRef: { ...proposedProduct, resourceType: 'commerce.catalog.product-category' },
      kind: 'CATEGORY' as const,
    };
    expect(
      yield* overlay.authorize(transaction([]), yield* boundaryRequest({ admissionSet: { entries: [category] } })),
    ).toBe('unavailable');
    const otherCounterparty = {
      counterpartyRef: { ...boundaryCounterparty, resourceId: '50000000-0000-4000-8000-000000000008' },
      kind: 'COUNTERPARTY' as const,
    };
    expect(yield* overlay.authorize(transaction([]), yield* boundaryRequest({ subject: otherCounterparty }))).toBe(
      'unavailable',
    );
    const retail = {
      kind: 'RETAIL_CUSTOMER_PROFILE' as const,
      profileRef: {
        moduleId: 'commerce.customer-context',
        resourceId: '50000000-0000-4000-8000-000000000003',
        resourceType: 'commerce.customer-context.retail-customer-profile',
        tenantId,
      },
    };
    expect(yield* overlay.authorize(transaction([]), yield* boundaryRequest({ subject: retail }))).toEqual({
      decision: 'denied',
      reasons: [BOUNDARY_SUBJECT_UNPROVABLE_REASON],
    });
  }),
);

const { legalEntityId: _seller, ...revisionScope } = scope;
const productRevisionRequest = ownerInput(
  createRuleRevisionCurrentnessTarget(
    Schema.decodeUnknownSync(CreateRuleRevisionPayloadSchema)({
      effect: 'ALLOW',
      expectedLatestRevision: 1,
      provenanceRef: 'catalog:publication',
      purpose: 'VISIBILITY',
      reason: 'Publish revised Product visibility',
      selector: { kind: 'PRODUCT', productRef: proposedProduct },
      stableRuleRef: stableRuleTarget,
    }),
    revisionScope,
  ),
  { operationKey: 'commerce.assortment.create-rule-revision', scope: revisionScope },
);
const revisionTransaction = (rows: Parameters<typeof transaction>[0] = [[stableRule], []]) => ({
  ...transaction(rows),
  scope: revisionScope,
});
const oldProductRevision = {
  ...allRevision,
  purpose: 'VISIBILITY',
  recordedAt: new Date('2026-01-01T00:00:00Z'),
  selectorKind: 'PRODUCT',
  selectorTargetOwnerModuleId: proposedProduct.moduleId,
  selectorTargetResourceId: proposedProduct.resourceId,
  selectorTargetResourceType: proposedProduct.resourceType,
  stableRuleId: stableRule.stableRuleId,
};
const retailBindingRequest = (profileId: string, channel = 'B2C') => {
  const proposal = Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)({
    audience: {
      kind: 'SUBJECT',
      subject: {
        kind: 'RETAIL_CUSTOMER_PROFILE',
        profileRef: {
          moduleId: 'commerce.customer-context',
          resourceId: profileId,
          resourceType: 'commerce.customer-context.retail-customer-profile',
          tenantId,
        },
      },
    },
    commercialScope: { ...retailScope, channelRef: { ...retailScope.channelRef, resourceId: channel } },
    effectiveFrom: '2021-01-01T00:00:00.000Z',
    provenanceRef: 'source',
    reason: 'hide product',
    ruleRevisionRef: {
      ownerModuleId: 'commerce.assortment',
      revision: '1',
      sourceRef: { ...revisionRef, tenantId },
    },
  });
  return ownerInput(createBindingCurrentnessTarget(proposal, scope), {
    operationKey: 'commerce.assortment.create-applicability-binding',
  });
};

it.effect('authorizes a retail profile only for a Current B2C visibility DENY on one active Product', () =>
  Effect.gen(function* retailProfileDeny() {
    const overlay = Context.get(yield* Layer.build(proposedOwner), OwnerAuthorizationOverlay);
    const deny = { ...oldProductRevision, effect: 'DENY' };
    const current = retailBindingRequest(currentProfileId);
    expect(yield* overlay.authorize(transaction([[deny], []]), current)).toBe('allowed');
    for (const row of [
      oldProductRevision,
      { ...deny, purpose: 'PURCHASE' },
      { ...deny, selectorKind: 'ALL' },
      { ...deny, selectorTargetResourceId: '50000000-0000-4000-8000-000000000002' },
    ]) {
      expect(yield* overlay.authorize(transaction([[row], []]), current)).toBe('unavailable');
    }
    for (const other of [
      retailBindingRequest('50000000-0000-4000-8000-000000000004'),
      retailBindingRequest(currentProfileId, 'B2B'),
    ]) {
      expect(yield* overlay.authorize(transaction([[deny], []]), other)).not.toBe('allowed');
    }
  }),
);

const newProductRevision = {
  ...oldProductRevision,
  recordedAt: new Date('2026-09-27T00:00:00Z'),
  revisionNumber: 2,
  ruleRevisionId: 'rule-revision-2',
  semanticFingerprint: 'b'.repeat(64),
};
const retailBinding = {
  actionInvocationId: 'published-binding',
  applicabilityBindingId: bindingRef.resourceId,
  bindingKind: 'SHARED',
  channelResourceId: retailScope.channelRef.resourceId,
  customerGroupResourceId: null,
  effectiveFrom: new Date('2026-02-01T00:00:00Z'),
  fixtureScopeVersion: null,
  legalEntityId,
  marketResourceId: retailScope.commerceMarketRef.resourceId,
  ruleRevisionId: oldProductRevision.ruleRevisionId,
  storefrontResourceId: retailScope.storefrontRef.resourceId,
  subjectKind: null,
  subjectResourceId: null,
  tenantId,
};
const replacementRequest = ownerInput(
  replaceBindingCurrentnessTarget(
    Schema.decodeUnknownSync(ReplaceApplicabilityBindingPayloadSchema)({
      effectiveAt: at.toISOString(),
      existingBindingRef: { ...bindingRef, tenantId },
      expectedExistingBasisFingerprint: 'c'.repeat(64),
      proposedAudience: { kind: 'SHARED' },
      proposedCommercialScope: retailScope,
      proposedEffectiveFrom: at.toISOString(),
      proposedRuleRevisionRef: {
        ownerModuleId: 'commerce.assortment',
        revision: '2',
        sourceRef: { ...revisionRef, resourceId: newProductRevision.ruleRevisionId, tenantId },
      },
      provenanceRef: 'catalog:publication',
      reason: 'Apply the revised visibility rule',
    }),
    scope,
  ),
  { operationKey: 'commerce.assortment.replace-applicability-binding' },
);
const replacementTransaction = ({
  binding = retailBinding,
  ends = [] as { effectiveTo: Date }[],
  newRetirements = [] as { effectiveAt: Date }[],
  next = newProductRevision,
  old = oldProductRevision,
  oldRetirements = [] as { effectiveAt: Date }[],
} = {}) => transaction([[binding], [old], ends, [old], oldRetirements, [next], newRetirements]);

const publicationOwner = (
  calls: string[],
  status: 'current' | 'not_active' | 'unavailable' = 'current',
  eligible = true,
) =>
  Layer.provide(
    assortmentOwnerAuthorizationOverlayLive,
    Layer.merge(
      Layer.succeed(AssortmentFixtureOwnerCurrentness, {
        check: () => Effect.die('ordinary publication used fixture proof'),
      }),
      Layer.succeed(AssortmentProposedOwnerCurrentness, {
        bindingScope: (bound, instant, binding) => {
          calls.push('scope');
          expect(bound).toEqual(scope);
          expect(DateTime.Order(instant, operationAt)).toBe(0);
          expect(binding.audience).toEqual({ kind: 'SHARED' });
          expect(binding.commercialScope).toEqual(retailScope);
          return Effect.succeed(eligible);
        },
        counterparty: () => Effect.die('SHARED publication asked Party Registry'),
        product: (bound, instant, product) => {
          calls.push('product');
          expect(bound.tenantId).toBe(tenantId);
          expect(DateTime.Order(instant, operationAt)).toBe(0);
          expect(product).toEqual(proposedProduct);
          return Effect.succeed(status);
        },
      }),
    ),
  );

it.effect('proves a tenant Product revision with one Catalog lookup', () =>
  Effect.gen(function* publicationProofs() {
    const calls: string[] = [];
    const overlay = Context.get(yield* Layer.build(publicationOwner(calls)), OwnerAuthorizationOverlay);
    expect(yield* overlay.authorize(revisionTransaction(), productRevisionRequest)).toBe('allowed');
    expect(calls).toEqual(['product']);
  }),
);

it.effect('reuses one scope and Product proof for both sides of a seller Binding replacement', () =>
  Effect.gen(function* replacementProofs() {
    const calls: string[] = [];
    const overlay = Context.get(yield* Layer.build(publicationOwner(calls)), OwnerAuthorizationOverlay);
    expect(yield* overlay.authorize(replacementTransaction(), replacementRequest)).toBe('allowed');
    expect(calls.toSorted()).toEqual(['product', 'scope']);
  }),
);

it.effect('cannot detach a publication proposal from its fingerprint, stable Rule, Binding or proposed Revision', () =>
  Effect.gen(function* publicationIdentity() {
    const overlay = Context.get(yield* Layer.build(proposedOwner), OwnerAuthorizationOverlay);
    for (const [request, tx] of [
      [productRevisionRequest, revisionTransaction],
      [replacementRequest, replacementTransaction],
    ] as const) {
      const { 'assortment.currentness.proposedFingerprint': fingerprint, ...withoutFingerprint } =
        request.ownerFacts ?? {};
      expect(fingerprint).toBeDefined();
      for (const ownerFacts of [
        {},
        withoutFingerprint,
        { ...request.ownerFacts, 'assortment.currentness.mode': 'retire' },
        { ...request.ownerFacts, 'assortment.currentness.proposedFingerprint': '0'.repeat(64) },
        { ...request.ownerFacts, 'assortment.currentness.recordId': 'other' },
      ]) {
        expect(yield* overlay.authorize(tx(), { ...request, ownerFacts })).toBe('unavailable');
      }
    }
    expect(
      yield* overlay.authorize(replacementTransaction(), {
        ...replacementRequest,
        ownerFacts: {
          ...replacementRequest.ownerFacts,
          'assortment.currentness.secondaryId': oldProductRevision.ruleRevisionId,
        },
      }),
    ).toBe('unavailable');
  }),
);

it.effect('requires the stable Rule to exist and still be active at the revision operation instant', () =>
  Effect.gen(function* activeStableRule() {
    const overlay = Context.get(yield* Layer.build(proposedOwner), OwnerAuthorizationOverlay);
    expect(yield* overlay.authorize(revisionTransaction([[]]), productRevisionRequest)).toBe('unavailable');
    expect(
      yield* overlay.authorize(revisionTransaction([[stableRule], [{ retiredAt: at }]]), productRevisionRequest),
    ).toBe('denied');
  }),
);

it.effect('requires a live Binding in the same scope and unretired revisions selecting the same Product', () =>
  Effect.gen(function* replacementBasis() {
    const overlay = Context.get(yield* Layer.build(proposedOwner), OwnerAuthorizationOverlay);
    expect(yield* overlay.authorize(replacementTransaction({ ends: [{ effectiveTo: at }] }), replacementRequest)).toBe(
      'denied',
    );
    for (const tx of [
      replacementTransaction({
        binding: { ...retailBinding, marketResourceId: '50000000-0000-4000-8000-000000000002' },
      }),
      replacementTransaction({
        old: { ...oldProductRevision, selectorTargetResourceId: '50000000-0000-4000-8000-000000000002' },
      }),
      replacementTransaction({ next: { ...newProductRevision, revisionNumber: 3 } }),
      replacementTransaction({ next: { ...newProductRevision, ruleRevisionId: oldProductRevision.ruleRevisionId } }),
      replacementTransaction({ oldRetirements: [{ effectiveAt: at }] }),
      replacementTransaction({ newRetirements: [{ effectiveAt: at }] }),
    ]) {
      expect(yield* overlay.authorize(tx, replacementRequest)).toBe('unavailable');
    }
  }),
);

it.effect('distinguishes inactive Products from unavailable Catalog proof and requires eligible seller scope', () =>
  Effect.gen(function* publicationOwnerDecisions() {
    for (const [status, decision] of [
      ['not_active', { decision: 'denied', reasons: [PRODUCT_NOT_ACTIVE_REASON] }],
      ['unavailable', 'unavailable'],
    ] as const) {
      const overlay = Context.get(yield* Layer.build(publicationOwner([], status)), OwnerAuthorizationOverlay);
      expect(yield* overlay.authorize(revisionTransaction(), productRevisionRequest)).toEqual(decision);
      expect(yield* overlay.authorize(replacementTransaction(), replacementRequest)).toEqual(decision);
    }
    const ineligible = Context.get(
      yield* Layer.build(publicationOwner([], 'current', false)),
      OwnerAuthorizationOverlay,
    );
    expect(yield* ineligible.authorize(replacementTransaction(), replacementRequest)).toBe('unavailable');
  }),
);

// Business-buyer search: a SHARED Binding on a storefront's B2B Channel and a company's own Binding.
const companyId = '50000000-0000-4000-8000-0000000000c1';
type BindingPayload = typeof CreateApplicabilityBindingPayloadSchema.Encoded;
type CompanyRef = Extract<
  Extract<BindingPayload['audience'], { readonly kind: 'SUBJECT' }>['subject'],
  { readonly kind: 'COUNTERPARTY' }
>['counterpartyRef'];
const companyRef: CompanyRef = {
  moduleId: 'party.registry',
  resourceId: companyId,
  resourceType: 'party.registry.counterparty',
  tenantId,
};
const b2bScope = { ...retailScope, channelRef: { ...retailScope.channelRef, resourceId: 'B2B' } };
const companyAudience = (counterpartyRef: CompanyRef = companyRef): BindingPayload['audience'] => ({
  kind: 'SUBJECT',
  subject: { counterpartyRef, kind: 'COUNTERPARTY' },
});
/** The owner question of a create, or none when the payload itself is refused before any owner is asked. */
const b2bBindingRequestOption = (
  audience: BindingPayload['audience'],
  commercialScope: BindingPayload['commercialScope'] = b2bScope,
) =>
  Schema.decodeUnknownOption(CreateApplicabilityBindingPayloadSchema)({
    audience,
    commercialScope,
    effectiveFrom: '2021-01-01T00:00:00.000Z',
    provenanceRef: 'source',
    reason: 'company assortment',
    ruleRevisionRef: { ownerModuleId: 'commerce.assortment', revision: '1', sourceRef: { ...revisionRef, tenantId } },
  }).pipe(
    // The Action refuses a reference of another Tenant before it states any owner question.
    Option.flatMap(Option.liftThrowable((proposal) => createBindingCurrentnessTarget(proposal, scope))),
    Option.map((target) =>
      ownerInput(target, {
        operationKey: 'commerce.assortment.create-applicability-binding',
      }),
    ),
  );
const b2bBindingRequest = (audience: BindingPayload['audience']) =>
  Option.getOrThrow(b2bBindingRequestOption(audience));
const companyRevision = { ...oldProductRevision, effect: 'ALLOW' };

/** Market, Registry and Catalog prove every scope and Product; Party Registry answers `counterparty` for the company. */
const currentCompany: ProposedCounterpartyCurrentness = { status: 'current' };
const companyOwner = (calls: string[], counterparty: ProposedCounterpartyCurrentness = currentCompany) =>
  Layer.provide(
    assortmentOwnerAuthorizationOverlayLive,
    Layer.merge(
      Layer.succeed(AssortmentFixtureOwnerCurrentness, {
        check: () => Effect.die('a company Binding used the fixture path'),
      }),
      Layer.succeed(AssortmentProposedOwnerCurrentness, {
        bindingScope: (bound, instant, binding) => {
          calls.push(`scope:${binding.commercialScope.channelRef.resourceId}`);
          expect(bound).toEqual(scope);
          expect(DateTime.Order(instant, operationAt)).toBe(0);
          return Effect.succeed(true);
        },
        counterparty: (bound, ref) => {
          calls.push(`counterparty:${ref.resourceId}`);
          expect(bound.legalEntityId).toBe(legalEntityId);
          return Effect.succeed(counterparty);
        },
        product: (_, __, product) => {
          calls.push('product');
          return Effect.succeed(product.resourceId === proposedProduct.resourceId ? 'current' : 'unavailable');
        },
      }),
    ),
  );

it.effect(
  "accepts a SHARED Binding on a storefront's B2B Channel with the proof a B2C one needs, naming no company",
  () =>
    Effect.gen(function* sharedB2b() {
      const calls: string[] = [];
      const overlay = Context.get(yield* Layer.build(companyOwner(calls)), OwnerAuthorizationOverlay);
      expect(
        yield* overlay.authorize(transaction([[companyRevision], []]), b2bBindingRequest({ kind: 'SHARED' })),
      ).toBe('allowed');
      expect(calls).toEqual(['scope:B2B', 'product']);
    }),
);

it.effect("accepts a company's own ALLOW or DENY Binding on B2B only for a Current Counterparty of the seller", () =>
  Effect.gen(function* companyBinding() {
    for (const effect of ['ALLOW', 'DENY'] as const) {
      const calls: string[] = [];
      const overlay = Context.get(yield* Layer.build(companyOwner(calls)), OwnerAuthorizationOverlay);
      expect(
        yield* overlay.authorize(
          transaction([[{ ...companyRevision, effect }], []]),
          b2bBindingRequest(companyAudience()),
        ),
      ).toBe('allowed');
      expect(calls).toEqual([`counterparty:${companyId}`, 'scope:B2B', 'product']);
    }
  }),
);

it.effect('refuses a Binding for a company that does not exist, is archived or merged, or is another seller’s', () =>
  Effect.gen(function* refusedCompany() {
    // Party Registry answers a Counterparty of another seller or Tenant as NOT_FOUND.
    for (const reason of ['NOT_FOUND', 'COUNTERPARTY_ARCHIVED', 'PARTY_ARCHIVED', 'PARTY_MERGED'] as const) {
      const calls: string[] = [];
      const overlay = Context.get(
        yield* Layer.build(companyOwner(calls, { reason, status: 'not_current' })),
        OwnerAuthorizationOverlay,
      );
      expect(
        yield* overlay.authorize(transaction([[companyRevision], []]), b2bBindingRequest(companyAudience())),
        reason,
      ).toBe('denied');
      expect(calls).toEqual([`counterparty:${companyId}`]);
    }
  }),
);

it.effect("keeps a company's Binding unavailable while Party Registry cannot answer or its Rule is unprovable", () =>
  Effect.gen(function* unprovenCompany() {
    const overlay = Context.get(
      yield* Layer.build(companyOwner([], { status: 'unavailable' })),
      OwnerAuthorizationOverlay,
    );
    expect(yield* overlay.authorize(transaction([[companyRevision], []]), b2bBindingRequest(companyAudience()))).toBe(
      'unavailable',
    );
    const calls: string[] = [];
    const current = Context.get(yield* Layer.build(companyOwner(calls)), OwnerAuthorizationOverlay);
    for (const row of [
      { ...companyRevision, selectorKind: 'ALL' },
      { ...companyRevision, purpose: 'PURCHASE' },
    ]) {
      expect(yield* current.authorize(transaction([[row], []]), b2bBindingRequest(companyAudience()))).toBe(
        'unavailable',
      );
    }
    expect(calls).toEqual([]);
  }),
);

it.effect(
  'never proves a company on B2C, in another spelling or Tenant, a Customer Group or a Retail profile on B2B',
  () =>
    Effect.gen(function* unprovable() {
      const calls: string[] = [];
      const overlay = Context.get(yield* Layer.build(companyOwner(calls)), OwnerAuthorizationOverlay);
      const retailProfile: BindingPayload['audience'] = {
        kind: 'SUBJECT',
        subject: {
          kind: 'RETAIL_CUSTOMER_PROFILE',
          profileRef: {
            moduleId: 'commerce.customer-context',
            resourceId: currentProfileId,
            resourceType: 'commerce.customer-context.retail-customer-profile',
            tenantId,
          },
        },
      };
      const customerGroup: BindingPayload['audience'] = {
        groupRef: {
          moduleId: 'commerce.customer-context',
          resourceId: '50000000-0000-4000-8000-0000000000a1',
          resourceType: 'commerce.customer-context.customer-group',
          tenantId,
        },
        kind: 'COMMERCE_CUSTOMER_GROUP',
      };
      for (const request of [
        b2bBindingRequestOption(companyAudience(), retailScope),
        b2bBindingRequestOption(companyAudience({ ...companyRef, resourceId: companyId.toUpperCase() })),
        b2bBindingRequestOption(companyAudience({ ...companyRef, tenantId: '60000000-0000-4000-8000-000000000001' })),
        // A Customer Group still never reaches a company (D3).
        b2bBindingRequestOption(customerGroup),
        b2bBindingRequestOption(retailProfile),
      ]) {
        // A payload the Action refuses to decode is never asked of any owner either.
        if (Option.isSome(request)) {
          expect(yield* overlay.authorize(transaction([[companyRevision], []]), request.value)).not.toBe('allowed');
        }
      }
      expect(calls.filter((call) => call.startsWith('counterparty'))).toEqual([]);
    }),
);

const b2bReplacementRequest = (audience: BindingPayload['audience'], existing = companyId) =>
  ownerInput(
    replaceBindingCurrentnessTarget(
      Schema.decodeUnknownSync(ReplaceApplicabilityBindingPayloadSchema)({
        effectiveAt: at.toISOString(),
        existingBindingRef: { ...bindingRef, tenantId },
        expectedExistingBasisFingerprint: 'c'.repeat(64),
        proposedAudience: audience,
        proposedCommercialScope: b2bScope,
        proposedEffectiveFrom: at.toISOString(),
        proposedRuleRevisionRef: {
          ownerModuleId: 'commerce.assortment',
          revision: '2',
          sourceRef: { ...revisionRef, resourceId: newProductRevision.ruleRevisionId, tenantId },
        },
        provenanceRef: 'catalog:publication',
        reason: `Replace the Binding of ${existing}`,
      }),
      scope,
    ),
    { operationKey: 'commerce.assortment.replace-applicability-binding' },
  );
type BindingRow = Omit<typeof retailBinding, 'subjectKind' | 'subjectResourceId'> & {
  readonly subjectKind: string | null;
  readonly subjectResourceId: string | null;
};
const b2bBinding: BindingRow = { ...retailBinding, channelResourceId: 'B2B' };
const companyBinding: BindingRow = {
  ...b2bBinding,
  bindingKind: 'SUBJECT',
  subjectKind: 'COUNTERPARTY',
  subjectResourceId: companyId,
};
/** The replacement's reads: the live Binding row, then the same old and new Revisions as the B2C replacement. */
const b2bReplacementTransaction = (binding: BindingRow) =>
  transaction([[binding], [oldProductRevision], [], [oldProductRevision], [], [newProductRevision], []]);

it.effect(
  'replaces a B2B SHARED or company Binding keeping its audience, and refuses a company no longer Current',
  () =>
    Effect.gen(function* replacements() {
      const calls: string[] = [];
      const overlay = Context.get(yield* Layer.build(companyOwner(calls)), OwnerAuthorizationOverlay);
      expect(
        yield* overlay.authorize(b2bReplacementTransaction(b2bBinding), b2bReplacementRequest({ kind: 'SHARED' })),
      ).toBe('allowed');
      expect(
        yield* overlay.authorize(b2bReplacementTransaction(companyBinding), b2bReplacementRequest(companyAudience())),
      ).toBe('allowed');
      expect(calls.filter((call) => call.startsWith('counterparty'))).toEqual([`counterparty:${companyId}`]);
      // Another company, or a company's Binding turned SHARED, is no replacement of the same audience.
      const other = companyAudience({ ...companyRef, resourceId: '50000000-0000-4000-8000-0000000000c2' });
      for (const [binding, audience] of [
        [companyBinding, other],
        [companyBinding, { kind: 'SHARED' } satisfies BindingPayload['audience']],
        [b2bBinding, companyAudience()],
      ] as const) {
        expect(yield* overlay.authorize(b2bReplacementTransaction(binding), b2bReplacementRequest(audience))).toBe(
          'unavailable',
        );
      }
      const archived = Context.get(
        yield* Layer.build(companyOwner([], { reason: 'COUNTERPARTY_ARCHIVED', status: 'not_current' })),
        OwnerAuthorizationOverlay,
      );
      expect(
        yield* archived.authorize(b2bReplacementTransaction(companyBinding), b2bReplacementRequest(companyAudience())),
      ).toBe('denied');
    }),
);

const defaultBindingRequest = (channel: string) => {
  const payload = Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)({
    audience: { kind: 'SHARED' },
    commercialScope: { ...retailScope, channelRef: { ...retailScope.channelRef, resourceId: channel } },
    effectiveFrom: '2021-01-01T00:00:00.000Z',
    provenanceRef: 'source',
    reason: 'shop default',
    ruleRevisionRef: {
      ownerModuleId: 'commerce.assortment',
      revision: '1',
      sourceRef: { ...revisionRef, tenantId },
    },
  });
  return ownerInput(createBindingCurrentnessTarget(payload, scope), {
    operationKey: 'commerce.assortment.create-applicability-binding',
  });
};
it.effect('admits fingerprinted ALL rules only through verified shared B2C bindings for each purpose', () =>
  Effect.gen(function* defaults() {
    const overlay = Context.get(yield* Layer.build(proposedOwner), OwnerAuthorizationOverlay);
    const b2c = defaultBindingRequest('B2C');
    for (const purpose of ['VISIBILITY', 'PURCHASE'] as const) {
      const rule = yield* Schema.decodeUnknownEffect(CreateRulePayloadSchema)({
        effect: 'ALLOW',
        provenanceRef: 'source',
        purpose,
        reason: 'shop default',
        selector: { kind: 'ALL' },
        stableCode: 'shop-default',
      });
      const request = ownerInput(createRuleCurrentnessTarget(rule, revisionScope), {
        operationKey: 'commerce.assortment.create-rule',
        scope: revisionScope,
      });
      expect(yield* overlay.authorize(revisionTransaction([]), request)).toBe('allowed');
      expect(
        yield* overlay.authorize(revisionTransaction([]), {
          ...request,
          ownerFacts: { ...request.ownerFacts, 'assortment.currentness.proposedFingerprint': 'stale' },
        }),
      ).toBe('unavailable');
      const row = {
        ...allRevision,
        purpose,
        selectorTargetOwnerModuleId: null,
        selectorTargetResourceId: null,
        selectorTargetResourceType: null,
        stableRuleId: stableRule.stableRuleId,
      };
      expect(yield* overlay.authorize(transaction([[row], []]), b2c)).toBe('allowed');
      expect(yield* overlay.authorize(transaction([[row], []]), defaultBindingRequest('B2B'))).toBe('unavailable');
      expect(yield* overlay.authorize(transaction([[row], [{ effectiveAt: at }]]), b2c)).toBe('unavailable');
      expect(yield* overlay.authorize(transaction([[{ ...row, recordedAt: futureAt }], []]), b2c)).toBe('unavailable');
      expect(yield* overlay.authorize(transaction([[{ ...row, revisionNumber: 2 }], []]), b2c)).toBe('unavailable');
      expect(yield* overlay.authorize(transaction([[{ ...row, selectorTargetResourceId: 'wrong' }], []]), b2c)).toBe(
        'unavailable',
      );
    }
    const exception = { ...oldProductRevision, effect: 'DENY', purpose: 'PURCHASE' };
    expect(yield* overlay.authorize(transaction([[exception], []]), b2c)).toBe('allowed');
    expect(yield* overlay.authorize(transaction([[exception], []]), defaultBindingRequest('B2B'))).toBe('unavailable');
  }),
);

it.effect('refuses a shared default when the Market and storefront binding cannot be verified', () =>
  Effect.gen(function* missingBindingScope() {
    const b2c = defaultBindingRequest('B2C');
    const unverified = Context.get(
      yield* Layer.build(
        Layer.provide(
          assortmentOwnerAuthorizationOverlayLive,
          Layer.merge(
            Layer.succeed(AssortmentFixtureOwnerCurrentness, { check: () => Effect.die('unexpected fixture') }),
            Layer.succeed(AssortmentProposedOwnerCurrentness, {
              bindingScope: () => Effect.succeed(false),
              counterparty: () => Effect.die('unexpected company'),
              product: () => Effect.die('unexpected product'),
            }),
          ),
        ),
      ),
      OwnerAuthorizationOverlay,
    );
    for (const purpose of ['VISIBILITY', 'PURCHASE'] as const) {
      const row = {
        ...allRevision,
        purpose,
        selectorTargetOwnerModuleId: null,
        selectorTargetResourceId: null,
        selectorTargetResourceType: null,
        stableRuleId: stableRule.stableRuleId,
      };
      expect(yield* unverified.authorize(transaction([[row], []]), b2c)).toBe('unavailable');
    }
  }),
);
