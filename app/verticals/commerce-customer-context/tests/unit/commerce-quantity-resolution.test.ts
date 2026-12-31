/* oxlint-disable anti-slop/no-conditional-empty-object-spread, anti-slop/no-unsafe-dictionary-type, effect-native/no-manual-tag-comparison -- Focused fixtures assert exact discriminated outcomes and sparse schema overrides; tracked in: #333; remove-when: fixture builders are generated from the quantity contract. */
import { DateTime, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';
import { commerceQuantityResolutionServicesFromPorts } from '../../src/api/commerce-quantity-resolution.read.ts';
import {
  CurrentCommerceQuantityAssignmentSchema,
  CurrentCommerceQuantityPolicySetSchema,
} from '../../shared/domain/customer-commerce-policy-administration.ts';
import {
  CurrentCommerceQuantityCatalogLineSchema,
  unavailableCommerceQuantityCatalogPort,
} from '../../shared/domain/commerce-quantity-catalog-port.ts';
import { unavailableCommerceQuantityPolicyPort } from '../../shared/domain/commerce-quantity-policy-port.ts';
import {
  CommerceQuantityResolutionOutcomeSchema,
  CommerceQuantityResolutionRequestSchema,
  resolveCommerceQuantity,
} from '../../shared/domain/commerce-quantity-resolution.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellingLegalEntityId = '22222222-2222-4222-8222-222222222222';
const observedAt = '2026-09-21T10:00:00.000Z';
const profileRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: 'retail-profile-1',
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
};
const productRef = {
  moduleId: 'commerce.catalog' as const,
  resourceId: '50000000-0000-4000-8000-000000000001',
  resourceType: 'commerce.catalog.product' as const,
  tenantId,
};
const variantRef = (resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType: 'commerce.catalog.variant' as const,
  tenantId,
});
const basis = {
  targetDivisibilityRevision: 7,
  targetRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: '50000000-0000-4000-8000-000000000002',
    resourceType: 'commerce.catalog.variant' as const,
    tenantId,
  },
  unitRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: '50000000-0000-4000-8000-000000000003',
    resourceType: 'commerce.catalog.product-unit' as const,
    tenantId,
  },
  unitRuleRevision: 9,
};
const completeness = (ownerRevision: string, nextApplicabilityBoundary?: string) => ({
  ...(nextApplicabilityBoundary === undefined ? {} : { nextApplicabilityBoundary }),
  observedAt,
  ownerRevision,
  scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: `${ownerRevision}:current` },
});

const request = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
  at: observedAt,
  lines: [
    {
      lineId: 'line-1',
      requestedQuantity: '5',
      selection: {
        productRef,
        variantRef: variantRef('50000000-0000-4000-8000-000000000002'),
      },
    },
  ],
  purchasingContext: {
    channelId: 'web',
    commerceMarketId: 'cz',
    sellingLegalEntityId,
    storefrontId: 'main',
    tenantId,
  },
  subject: { kind: 'GUEST' },
});

const catalogLine = (overrides: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(CurrentCommerceQuantityCatalogLineSchema)({
    lineId: 'line-1',
    selection: {
      basis,
      catalogSelection: request.lines[0]?.selection,
      completeness: completeness('catalog:12'),
      divisible: true,
      equivalentSelectionKey: 'selection-equivalence:1',
      hierarchyRevision: 'hierarchy:4',
      normalizedQuantity: '5',
      ownerRevision: 'selection:12',
      physicalMultiple: '1',
      requestedQuantity: '5',
      ...overrides,
    },
  });

const uuids = [
  '30000000-0000-4000-8000-000000000001',
  '30000000-0000-4000-8000-000000000002',
  '30000000-0000-4000-8000-000000000003',
  '30000000-0000-4000-8000-000000000004',
  '30000000-0000-4000-8000-000000000005',
] as const;
const assignmentIds = {
  broken: '40000000-0000-4000-8000-000000000002',
  primary: '40000000-0000-4000-8000-000000000001',
} as const;

const rule = (
  policyRevisionId: string,
  input: {
    readonly audience?: 'SHARED' | 'ASSIGNMENT_ONLY';
    readonly constraintMode?: 'NON_RELAXABLE_CONSTRAINT' | 'REPLACEABLE_ENVELOPE';
    readonly envelope?:
      | { readonly kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' }
      | {
          readonly kind: 'BOUNDED';
          readonly maximum: null | string;
          readonly minimum: null | string;
          readonly multiple: null | string;
        };
    readonly scopeKind?: 'CHANNEL_SELLER' | 'MARKET_CHANNEL_SELLER' | 'STOREFRONT_MARKET_CHANNEL_SELLER';
    readonly selector?:
      | { readonly kind: 'ALL' }
      | { readonly kind: 'PRODUCT'; readonly productRef: typeof productRef }
      | { readonly kind: 'VARIANT'; readonly variantRef: ReturnType<typeof variantRef> };
  } = {},
) => {
  const scopeKind = input.scopeKind ?? 'MARKET_CHANNEL_SELLER';
  return {
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    effectiveTo: null,
    policyRevisionId,
    scope: {
      channelId: 'web',
      ...(scopeKind === 'CHANNEL_SELLER' ? {} : { commerceMarketId: 'cz' }),
      kind: scopeKind,
      sellingLegalEntityId,
      ...(scopeKind === 'STOREFRONT_MARKET_CHANNEL_SELLER' ? { storefrontId: 'main' } : {}),
    },
    value: {
      audience: input.audience ?? 'SHARED',
      basis,
      constraintMode: input.constraintMode ?? 'REPLACEABLE_ENVELOPE',
      envelope: input.envelope ?? { kind: 'NO_COMMERCIAL_QUANTITY_RESTRICTION' },
      kind: 'COMMERCE_QUANTITY_RULE',
      selector: input.selector ?? { kind: 'ALL' },
    },
  };
};

const assignment = (assignmentId: string, policyRevisionId: string) =>
  Schema.decodeUnknownSync(CurrentCommerceQuantityAssignmentSchema)({
    assignmentId,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    effectiveTo: null,
    profile: { kind: 'RETAIL', profileRef },
    ruleRevisionRef: {
      moduleId: 'commerce.customer-context',
      resourceId: policyRevisionId,
      resourceType: 'commerce.customer-context.commerce-quantity-rule',
      tenantId,
    },
    sellingLegalEntityId,
  });

const policy = (candidates: readonly unknown[], assignments: readonly unknown[] = []) =>
  Schema.decodeUnknownSync(CurrentCommerceQuantityPolicySetSchema)({
    assignmentSet: { assignments, completeness: completeness('assignments:3') },
    ruleSet: { candidates, completeness: completeness('rules:9') },
  });

const resolve = (
  candidates: readonly unknown[],
  options: {
    readonly assignments?: readonly unknown[];
    readonly catalogLines?: readonly ReturnType<typeof catalogLine>[];
    readonly resolutionRequest?: typeof request;
  } = {},
) =>
  resolveCommerceQuantity({
    catalogLines: options.catalogLines ?? [catalogLine()],
    policy: policy(candidates, options.assignments),
    request: options.resolutionRequest ?? request,
  });

describe('Commerce Quantity resolution', () => {
  it('selects Catalog specificity before a concrete-profile ALL assignment', () => {
    const productRule = rule(uuids[0], { selector: { kind: 'PRODUCT', productRef } });
    const assignedAll = rule(uuids[1], { audience: 'ASSIGNMENT_ONLY' });
    const profileRequest = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
      ...request,
      subject: { kind: 'RETAIL', profileRef },
    });
    const outcome = resolve([productRule, assignedAll], {
      assignments: [assignment(assignmentIds.primary, uuids[1])],
      resolutionRequest: profileRequest,
    });

    expect(outcome._tag).toBe('COMMERCE_QUANTITY_PERMITTED');
    if (outcome._tag === 'COMMERCE_QUANTITY_PERMITTED') {
      expect(outcome.lines[0]?.winningRuleRevisionId).toBe(uuids[0]);
    }
  });

  it('selects a same-specificity profile exception before a shared envelope and before commercial scope', () => {
    const assignedProduct = rule(uuids[0], {
      audience: 'ASSIGNMENT_ONLY',
      scopeKind: 'CHANNEL_SELLER',
      selector: { kind: 'PRODUCT', productRef },
    });
    const sharedProduct = rule(uuids[1], {
      scopeKind: 'STOREFRONT_MARKET_CHANNEL_SELLER',
      selector: { kind: 'PRODUCT', productRef },
    });
    const profileRequest = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
      ...request,
      subject: { kind: 'RETAIL', profileRef },
    });
    const outcome = resolve([sharedProduct, assignedProduct], {
      assignments: [assignment(assignmentIds.primary, uuids[0])],
      resolutionRequest: profileRequest,
    });

    expect(outcome._tag).toBe('COMMERCE_QUANTITY_PERMITTED');
    if (outcome._tag === 'COMMERCE_QUANTITY_PERMITTED') {
      expect(outcome.lines[0]?.winningRuleRevisionId).toBe(uuids[0]);
    }
  });

  it('reports a same-rank replacement conflict instead of merging envelopes', () => {
    const outcome = resolve([
      rule(uuids[0], { selector: { kind: 'PRODUCT', productRef } }),
      rule(uuids[1], { selector: { kind: 'PRODUCT', productRef } }),
    ]);
    expect(outcome).toMatchObject({
      _tag: 'INCONSISTENT_COMMERCE_QUANTITY_POLICY',
      ruleRevisionIds: [uuids[0], uuids[1]],
    });
  });

  it('fails a profile on an assignment whose immutable rule revision is absent', () => {
    const profileRequest = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
      ...request,
      subject: { kind: 'RETAIL', profileRef },
    });
    const outcome = resolve([rule(uuids[0])], {
      assignments: [assignment(assignmentIds.broken, uuids[1])],
      resolutionRequest: profileRequest,
    });
    expect(outcome).toMatchObject({
      _tag: 'BROKEN_COMMERCE_QUANTITY_ASSIGNMENT',
      assignmentId: assignmentIds.broken,
      ruleRevisionId: uuids[1],
    });
  });

  it('keeps assigned rules out of Guest resolution', () => {
    const assignedOnly = rule(uuids[0], {
      audience: 'ASSIGNMENT_ONLY',
      envelope: { kind: 'BOUNDED', maximum: null, minimum: '10', multiple: null },
      selector: { kind: 'PRODUCT', productRef },
    });
    const shared = rule(uuids[1], { selector: { kind: 'PRODUCT', productRef } });
    const outcome = resolve([assignedOnly, shared], {
      assignments: [assignment(assignmentIds.primary, uuids[0])],
    });
    expect(outcome._tag).toBe('COMMERCE_QUANTITY_PERMITTED');
    if (outcome._tag === 'COMMERCE_QUANTITY_PERMITTED') {
      expect(outcome.lines[0]?.winningRuleRevisionId).toBe(uuids[1]);
    }
  });

  it('applies the whole winning envelope and every non-relaxable constraint conjunctively', () => {
    const outcome = resolve([
      rule(uuids[0], {
        envelope: { kind: 'BOUNDED', maximum: '20', minimum: '1', multiple: '5' },
        selector: { kind: 'PRODUCT', productRef },
      }),
      rule(uuids[1], {
        constraintMode: 'NON_RELAXABLE_CONSTRAINT',
        envelope: { kind: 'BOUNDED', maximum: '8', minimum: null, multiple: null },
        selector: { kind: 'PRODUCT', productRef },
      }),
    ]);
    expect(outcome._tag).toBe('COMMERCE_QUANTITY_PERMITTED');

    const multipleSeven = resolve(
      [
        rule(uuids[0], {
          envelope: { kind: 'BOUNDED', maximum: '20', minimum: '1', multiple: '5' },
          selector: { kind: 'PRODUCT', productRef },
        }),
      ],
      {
        catalogLines: [catalogLine({ normalizedQuantity: '7', requestedQuantity: '7' })],
        resolutionRequest: Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
          ...request,
          lines: [{ ...request.lines[0], requestedQuantity: '7' }],
        }),
      },
    );
    expect(multipleSeven).toMatchObject({ _tag: 'COMMERCE_QUANTITY_REJECTED', limit: '5', reason: 'NOT_MULTIPLE' });
  });

  it('aggregates split rows only for the exact equivalent Catalog Selection', () => {
    const minimumTen = rule(uuids[0], {
      envelope: { kind: 'BOUNDED', maximum: null, minimum: '10', multiple: null },
      selector: { kind: 'PRODUCT', productRef },
    });
    const secondRequestLine = {
      lineId: 'line-2',
      requestedQuantity: '4',
      selection: request.lines[0]?.selection,
    };
    const twoLineRequest = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
      ...request,
      lines: [{ ...request.lines[0], requestedQuantity: '4' }, secondRequestLine],
    });
    const outcome = resolve([minimumTen], {
      catalogLines: [
        catalogLine({ normalizedQuantity: '4', requestedQuantity: '4' }),
        Schema.decodeUnknownSync(CurrentCommerceQuantityCatalogLineSchema)({
          lineId: 'line-2',
          selection: {
            ...catalogLine({ normalizedQuantity: '4', requestedQuantity: '4' }).selection,
          },
        }),
      ],
      resolutionRequest: twoLineRequest,
    });
    expect(outcome).toMatchObject({
      _tag: 'COMMERCE_QUANTITY_REJECTED',
      actualQuantity: '8',
      reason: 'BELOW_MINIMUM',
    });
  });

  it('does not pool different Variants, configurations, or set constituents', () => {
    const firstVariant = variantRef('50000000-0000-4000-8000-000000000004');
    const secondVariant = variantRef('50000000-0000-4000-8000-000000000005');
    const variantOneRule = rule(uuids[0], {
      envelope: { kind: 'BOUNDED', maximum: null, minimum: '5', multiple: null },
      selector: { kind: 'VARIANT', variantRef: firstVariant },
    });
    const variantTwoRule = rule(uuids[1], {
      envelope: { kind: 'BOUNDED', maximum: null, minimum: '5', multiple: null },
      selector: { kind: 'VARIANT', variantRef: secondVariant },
    });
    const secondRequestLine = {
      lineId: 'line-2',
      requestedQuantity: '4',
      selection: { productRef, variantRef: secondVariant },
    };
    const twoLineRequest = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
      ...request,
      lines: [
        { ...request.lines[0], requestedQuantity: '4', selection: { productRef, variantRef: firstVariant } },
        secondRequestLine,
      ],
    });
    const outcome = resolve([variantOneRule, variantTwoRule], {
      catalogLines: [
        catalogLine({
          basis: { ...basis, targetRef: firstVariant },
          catalogSelection: { productRef, variantRef: firstVariant },
          equivalentSelectionKey: 'variant-1:configuration-1',
          normalizedQuantity: '4',
          requestedQuantity: '4',
        }),
        Schema.decodeUnknownSync(CurrentCommerceQuantityCatalogLineSchema)({
          lineId: 'line-2',
          selection: {
            ...catalogLine({
              basis: { ...basis, targetRef: secondVariant },
              catalogSelection: { productRef, variantRef: secondVariant },
              equivalentSelectionKey: 'variant-2:configuration-2',
              normalizedQuantity: '4',
              requestedQuantity: '4',
            }).selection,
          },
        }),
      ],
      resolutionRequest: twoLineRequest,
    });
    expect(outcome).toMatchObject({ _tag: 'COMMERCE_QUANTITY_REJECTED', actualQuantity: '4', reason: 'BELOW_MINIMUM' });
  });

  it('rejects normalization changes instead of silently rounding requested Quantity', () => {
    const outcome = resolve([rule(uuids[0])], {
      catalogLines: [catalogLine({ normalizedQuantity: '10', requestedQuantity: '7' })],
      resolutionRequest: Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
        ...request,
        lines: [{ ...request.lines[0], requestedQuantity: '7' }],
      }),
    });
    expect(outcome).toMatchObject({
      _tag: 'COMMERCE_QUANTITY_REJECTED',
      actualQuantity: '7',
      limit: '10',
      reason: 'NORMALIZATION_REQUIRED',
    });
  });

  it('fails closed on stale Catalog or incomplete policy evidence', () => {
    const staleCatalog = resolve([rule(uuids[0])], {
      catalogLines: [
        catalogLine({
          completeness: {
            ...completeness('catalog:old'),
            nextApplicabilityBoundary: '2026-09-21T09:00:00.000Z',
            observedAt: '2026-09-21T08:00:00.000Z',
          },
        }),
      ],
    });
    expect(staleCatalog).toEqual({
      _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE',
      reason: 'CATALOG_EVIDENCE_STALE',
    });

    const stalePolicy = resolveCommerceQuantity({
      catalogLines: [catalogLine()],
      policy: Schema.decodeUnknownSync(CurrentCommerceQuantityPolicySetSchema)({
        assignmentSet: {
          assignments: [],
          completeness: {
            ...completeness('assignments:old'),
            nextApplicabilityBoundary: '2026-09-21T09:00:00.000Z',
            observedAt: '2026-09-21T08:00:00.000Z',
          },
        },
        ruleSet: { candidates: [rule(uuids[0])], completeness: completeness('rules:9') },
      }),
      request,
    });
    expect(stalePolicy).toEqual({
      _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE',
      reason: 'POLICY_EVIDENCE_STALE',
    });
  });

  it('retains a complete accepted decision snapshot without Current-rule recomputation', () => {
    const accepted = resolve([rule(uuids[0], { selector: { kind: 'PRODUCT', productRef } })]);
    expect(Schema.is(CommerceQuantityResolutionOutcomeSchema)(accepted)).toBe(true);
    const changedCurrent = resolve([
      rule(uuids[1], {
        envelope: { kind: 'BOUNDED', maximum: '1', minimum: null, multiple: null },
        selector: { kind: 'PRODUCT', productRef },
      }),
    ]);
    expect(changedCurrent._tag).toBe('COMMERCE_QUANTITY_REJECTED');
    expect(accepted._tag).toBe('COMMERCE_QUANTITY_PERMITTED');
    if (accepted._tag === 'COMMERCE_QUANTITY_PERMITTED') {
      expect(accepted.lines[0]?.winningRuleRevisionId).toBe(uuids[0]);
      expect(accepted.lines[0]?.catalogOwnerRevision).toBe('selection:12');
      expect(accepted.ruleCompleteness.ownerRevision).toBe('rules:9');
    }
  });

  it.effect('keeps production fail-closed while Catalog and policy owner adapters are unavailable', () =>
    Effect.gen(function* failClosed() {
      const catalogFailure = yield* unavailableCommerceQuantityCatalogPort()
        .resolveCurrentSelections({ lines: request.lines, observedAt, tenantId })
        .pipe(Effect.flip);
      const policyFailure = yield* unavailableCommerceQuantityPolicyPort().readCurrent(observedAt).pipe(Effect.flip);
      expect(catalogFailure._tag).toBe('CommerceQuantityCatalogUnavailable');
      expect(policyFailure._tag).toBe('CommerceQuantityPolicyUnavailable');
    }),
  );

  it('rejects caller-authored monetary quantity and unsupported selector fields at schema boundaries', () => {
    expect(() =>
      // The governed read runtime decodes read input closed (core-runtime `reads/runtime.ts`).
      Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema, { onExcessProperty: 'error' })({
        ...request,
        lines: [{ ...request.lines[0], monetaryAmount: '100.00' }],
      }),
    ).toThrow();
  });
});

describe('Issue #333 audit: reusable policy versus exact Catalog basis', () => {
  it('applies one Product rule to two independently evidenced Variants without pooling them', () => {
    const secondVariant = variantRef('50000000-0000-4000-8000-000000000004');
    const secondSelection = { productRef, variantRef: secondVariant };
    const secondLine = {
      ...catalogLine({
        basis: { ...basis, targetDivisibilityRevision: 2, targetRef: secondVariant },
        catalogSelection: secondSelection,
        equivalentSelectionKey: 'second-exact-variant',
        hierarchyRevision: 'hierarchy:second',
        ownerRevision: 'selection:second',
      }),
      lineId: 'line-2',
    };
    const twoLines = Schema.decodeUnknownSync(CommerceQuantityResolutionRequestSchema)({
      ...request,
      lines: [...request.lines, { lineId: 'line-2', requestedQuantity: '5', selection: secondSelection }],
    });
    const outcome = resolve(
      [
        rule(uuids[0], {
          envelope: { kind: 'BOUNDED', maximum: '5', minimum: '5', multiple: '5' },
          selector: { kind: 'PRODUCT', productRef },
        }),
      ],
      { catalogLines: [catalogLine(), secondLine], resolutionRequest: twoLines },
    );
    expect(outcome).toMatchObject({
      _tag: 'COMMERCE_QUANTITY_PERMITTED',
      lines: [
        { basis, lineIds: ['line-1'], normalizedQuantity: '5' },
        {
          basis: { targetDivisibilityRevision: 2, targetRef: secondVariant },
          lineIds: ['line-2'],
          normalizedQuantity: '5',
        },
      ],
    });
  });

  it('selects a narrower valid envelope before validating an overridden incompatible ALL basis', () => {
    const fallback = rule(uuids[0]);
    const incompatibleFallback = {
      ...fallback,
      value: {
        ...fallback.value,
        basis: {
          ...basis,
          unitRef: { ...basis.unitRef, resourceId: '50000000-0000-4000-8000-000000000005' },
        },
      },
    };
    const exact = rule(uuids[1], { selector: { kind: 'VARIANT', variantRef: basis.targetRef } });
    expect(resolve([incompatibleFallback, exact])).toMatchObject({
      _tag: 'COMMERCE_QUANTITY_PERMITTED',
      lines: [{ winningRuleRevisionId: uuids[1] }],
    });
    expect(resolve([incompatibleFallback])).toMatchObject({
      _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE',
      reason: 'CATALOG_BASIS_STALE',
    });
    expect(
      resolve([
        {
          ...incompatibleFallback,
          value: {
            ...incompatibleFallback.value,
            constraintMode: 'NON_RELAXABLE_CONSTRAINT',
          },
        },
        exact,
      ]),
    ).toMatchObject({ _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE', reason: 'CATALOG_BASIS_STALE' });
  });

  it('never treats an explicitly assignment-only rule with no Current assignment as shared', () => {
    const shared = rule(uuids[0]);
    const privateRule = rule(uuids[1], { selector: { kind: 'PRODUCT', productRef } });
    const outcome = resolve([shared, { ...privateRule, value: { ...privateRule.value, audience: 'ASSIGNMENT_ONLY' } }]);
    expect(outcome).toMatchObject({
      _tag: 'COMMERCE_QUANTITY_PERMITTED',
      lines: [{ winningRuleRevisionId: uuids[0] }],
    });
  });
});

describe('Issue #333 audit: Current owner observation and final validation', () => {
  it.effect('accepts real observation latency and retains the actual owner times', () =>
    Effect.gen(function* latencyIsNotStaleness() {
      yield* TestClock.setTime(Date.parse(observedAt));
      let catalogReads = 0;
      const observations: string[] = [];
      const services = commerceQuantityResolutionServicesFromPorts(
        {
          resolveCurrentSelections: () =>
            Effect.gen(function* delayedCatalogRead() {
              catalogReads += 1;
              yield* TestClock.adjust(5);
              const actualObservation = DateTime.formatIso(yield* DateTime.now);
              observations.push(actualObservation);
              return [catalogLine({ completeness: { ...completeness('catalog:12'), observedAt: actualObservation } })];
            }),
        },
        {
          readCurrent: (at) =>
            Effect.succeed(
              Schema.decodeUnknownSync(CurrentCommerceQuantityPolicySetSchema)({
                ...policy([rule(uuids[0])]),
                assignmentSet: {
                  ...policy([]).assignmentSet,
                  completeness: { ...completeness('assignments:3'), observedAt: at },
                },
                ruleSet: {
                  ...policy([rule(uuids[0])]).ruleSet,
                  completeness: { ...completeness('rules:9'), observedAt: at },
                },
              }),
            ),
        },
      );
      const result = yield* services.resolve(request);
      expect(result).toMatchObject({ _tag: 'COMMERCE_QUANTITY_PERMITTED' });
      expect(catalogReads).toBe(2);
      if (result._tag === 'COMMERCE_QUANTITY_PERMITTED') {
        expect(result.lines[0]?.catalogCompleteness.observedAt).toBe(observations[1]);
        expect(result.observedAt).toBe('2026-09-21T10:00:00.010Z');
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('discards a changed Catalog attempt and retries both owners without old/new mixing', () =>
    Effect.gen(function* changedCatalogRetries() {
      yield* TestClock.setTime(Date.parse(observedAt));
      let reads = 0;
      let policyReads = 0;
      const services = commerceQuantityResolutionServicesFromPorts(
        {
          resolveCurrentSelections: () =>
            Effect.sync(() => {
              reads += 1;
              return [
                catalogLine({
                  completeness: completeness(reads === 1 ? 'catalog:12' : 'catalog:13'),
                  ownerRevision: reads === 1 ? 'selection:12' : 'selection:13',
                }),
              ];
            }),
        },
        {
          readCurrent: () =>
            Effect.sync(() => {
              policyReads += 1;
              return policy([rule(uuids[0])]);
            }),
        },
      );
      const result = yield* services.resolve(request);
      expect(result).toMatchObject({
        _tag: 'COMMERCE_QUANTITY_PERMITTED',
        lines: [{ catalogOwnerRevision: 'selection:13' }],
      });
      expect(reads).toBe(4);
      expect(policyReads).toBe(4);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('does not publish success when the material policy set keeps changing', () =>
    Effect.gen(function* unstablePolicyFailsClosed() {
      yield* TestClock.setTime(Date.parse(observedAt));
      let reads = 0;
      const services = commerceQuantityResolutionServicesFromPorts(
        {
          resolveCurrentSelections: () => Effect.succeed([catalogLine()]),
        },
        {
          readCurrent: () =>
            Effect.sync(() => {
              reads += 1;
              const current = policy([rule(uuids[0])]);
              return { ...current, ruleSet: { ...current.ruleSet, completeness: completeness(`rules:${reads}`) } };
            }),
        },
      );
      expect(yield* services.resolve(request)).toEqual({
        _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE',
        reason: 'POLICY_EVIDENCE_STALE',
      });
      expect(reads).toBe(6);
    }).pipe(withStandInDatabaseClock),
  );
});

describe('Commercial purchase Unit and exact Catalog physical basis', () => {
  it('does not pin a declarative Unit rule to one physical target or Unit rounding revision', () => {
    const base = rule(uuids[0]);
    const unitRule = { ...base, value: { ...base.value, basis: { kind: 'PURCHASE_UNIT', unitRef: basis.unitRef } } };
    const current = catalogLine({ basis: { ...basis, targetDivisibilityRevision: 8, unitRuleRevision: 10 } });
    expect(resolveCommerceQuantity({ catalogLines: [current], policy: policy([unitRule]), request })._tag).toBe(
      'COMMERCE_QUANTITY_PERMITTED',
    );
    const otherUnit = { ...basis.unitRef, resourceId: '50000000-0000-4000-8000-000000000099' };
    const incompatible = catalogLine({ basis: { ...basis, unitRef: otherUnit } });
    expect(
      resolveCommerceQuantity({ catalogLines: [incompatible], policy: policy([unitRule]), request }),
    ).toMatchObject({
      _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE',
      reason: 'CATALOG_BASIS_STALE',
    });
    const foreignTarget = catalogLine({
      basis: { ...basis, targetRef: variantRef('50000000-0000-4000-8000-000000000098') },
    });
    expect(
      resolveCommerceQuantity({ catalogLines: [foreignTarget], policy: policy([unitRule]), request }),
    ).toMatchObject({
      _tag: 'COMMERCE_QUANTITY_POLICY_UNVERIFIABLE',
      reason: 'CATALOG_SELECTION_MISMATCH',
    });
  });

  it.effect('does not turn an owner outage into permission or absence', () =>
    Effect.gen(function* ownerOutage() {
      const service = commerceQuantityResolutionServicesFromPorts(
        unavailableCommerceQuantityCatalogPort(),
        unavailableCommerceQuantityPolicyPort(),
      );
      const failure = yield* service.resolve(request).pipe(Effect.flip);
      expect(['CommerceQuantityCatalogUnavailable', 'CommerceQuantityPolicyUnavailable']).toContain(failure._tag);
    }),
  );
});
