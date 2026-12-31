import { NodeCrypto } from '@effect/platform-node';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Effect, Ref, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import type { CatalogSelectionCurrentFacts } from '../../shared/domain/catalog-selection-assessment.ts';
import {
  CatalogSelectionBasisSchema,
  CatalogSelectionMembershipSchema,
} from '@app/catalog-selection-contracts/catalog-selection-evidence';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { CatalogSelectionInjectedOwnerEvidenceSchema } from '../../shared/domain/catalog-selection-owner-contract.ts';
import { CatalogPersistenceUnavailable } from '../../src/persistence/errors.ts';
import {
  assembleCatalogSelectionEvidence,
  catalogSelectionEvidenceFromCurrentReader,
  catalogSelectionEvidenceForScope,
} from '../../src/persistence/catalog-selection-evidence-service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const foreignTenantId = '99999999-9999-4999-8999-999999999999';
const ref = (resourceType: string, resourceId: string, tenant = tenantId) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId: tenant,
});
const productRef = ref('commerce.catalog.product', '22222222-2222-4222-8222-222222222222');
const variantRef = ref('commerce.catalog.variant', '33333333-3333-4333-8333-333333333333');
const typeRef = ref('commerce.catalog.product-type', '44444444-4444-4444-8444-444444444444');
const attrDefRef = ref('commerce.catalog.attribute-definition', '55555555-5555-4555-8555-555555555555');
const valueSetRef = ref('commerce.catalog.attribute-value-set', '66666666-6666-4666-8666-666666666666');
const configDefRef = ref('commerce.catalog.configuration-definition', '77777777-7777-4777-8777-777777777777');
const unitRef = ref('commerce.catalog.unit', '88888888-8888-4888-8888-888888888888');
const unitRuleRef = ref('commerce.catalog.product-unit', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
const categoryRef = ref('commerce.catalog.product-category', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
const assessedAt = '2026-09-18T12:00:00.000Z';

const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:selection-evidence-service:run:1',
    authMethod: 'system',
    principalId: '44444444-4444-4444-8444-444444444444',
    tenantId,
  }),
  correlationId: 'selection-evidence-service',
};

const decodeSelection = Schema.decodeUnknownSync(CatalogSelectionSchema, { onExcessProperty: 'error' });
const decodeBasis = Schema.decodeUnknownSync(CatalogSelectionBasisSchema, { onExcessProperty: 'error' });
const decodeMembership = Schema.decodeUnknownSync(CatalogSelectionMembershipSchema, { onExcessProperty: 'error' });
const decodeInjected = Schema.decodeUnknownSync(CatalogSelectionInjectedOwnerEvidenceSchema, {
  onExcessProperty: 'error',
});
const fact = (role: string, resourceRef: ReturnType<typeof ref>, revision: number) =>
  decodeBasis({ role, source: { resourceRef, revision } });

const selection = decodeSelection({ productRef, variantRef });
const purchaseBasis = [
  fact('PRODUCT', productRef, 4),
  fact('VARIANT', variantRef, 2),
  fact('PRODUCT_TYPE', typeRef, 1),
  fact('VARIANT_AXIS', productRef, 3),
  fact('INHERITED_VALUE', valueSetRef, 5),
  fact('UNIT_RULE', unitRuleRef, 6),
  fact('UNIT_TARGET_DIVISIBILITY', variantRef, 2),
];

const observedFacts = (input: {
  readonly basis: CatalogSelectionCurrentFacts['basis'];
  readonly productLifecycle?: 'ACTIVE' | 'RETIRED';
  readonly purpose?: string;
  readonly selection?: CatalogSelection;
  readonly variantLifecycle?: 'ACTIVE' | 'RETIRED';
}): CatalogSelectionCurrentFacts => ({
  assessedAt,
  basis: input.basis,
  dependentFactsComplete: true,
  membership: decodeMembership({
    attestationId: 'catalog-membership-service-1',
    observedAt: assessedAt,
    productRef: selection.productRef,
    source: 'CATALOG_OWNER_CURRENT_READ',
    variant: { resourceRef: selection.variantRef, revision: 2 },
  }),
  productLifecycle: input.productLifecycle ?? 'ACTIVE',
  purpose: input.purpose ?? 'PURCHASE_ACCEPTANCE',
  selection: input.selection ?? selection,
  source: 'CATALOG_OWNER_CURRENT_READ',
  status: 'OBSERVED',
  variantLifecycle: input.variantLifecycle ?? 'ACTIVE',
});

const failingLimit = () => Effect.fail(new Error('database offline'));
// The set-based load awaits the condition or its ordering; a single-row read limits it.
const failingWhere = () => Object.assign(failingLimit(), { limit: failingLimit, orderBy: failingLimit });
const failingJoin = () => ({ leftJoin: failingJoin, where: failingWhere });
const failingFrom = failingJoin;
const unavailableOwnerTransaction = { select: () => ({ from: failingFrom }) };
const untouchedTransaction = {
  insert: () => {
    throw new Error('must not write');
  },
  select: () => {
    throw new Error('must not query');
  },
};

const unprovableFacts = (reason: string): CatalogSelectionCurrentFacts => ({
  assessedAt,
  basis: [],
  purpose: 'PURCHASE_ACCEPTANCE',
  reason,
  selection,
  source: 'CATALOG_OWNER_CURRENT_READ',
  status: 'INDETERMINATE',
});

/** One assessment whose first and revalidating owner reads give the two reasons. */
const assessUnprovable = Effect.fn('assessUnprovable')(function* assessUnprovable(first: string, second: string) {
  const reads = yield* Ref.make([first, second]);
  return yield* catalogSelectionEvidenceFromCurrentReader({
    read: () =>
      Ref.getAndUpdate(reads, ([, ...rest]) => rest).pipe(Effect.map(([reason = second]) => unprovableFacts(reason))),
  }).assess({ purpose: 'PURCHASE_ACCEPTANCE', selection });
});

describe('Catalog Selection evidence assembly service', () => {
  for (const change of ['STABLE', 'ALLOWANCE', 'TYPE_REVISION_ID', 'INHERITED_VALUE'] as const) {
    it.layer(NodeCrypto.layer)((suite) => {
      suite.effect(`revalidates exact Set component-scoped ${change} source identity`, () =>
        Effect.gen(function* componentScopedToken() {
          const composition = {
            resourceRef: ref('commerce.catalog.set-composition', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
            revision: 1,
          };
          const setSelection = decodeSelection({ ...selection, setComposition: composition });
          const subject = { componentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', composition, kind: 'SET_COMPONENT' };
          const componentProduct = ref('commerce.catalog.product', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');
          const reads = yield* Ref.make(0);
          const currentBasis = {
            read: () =>
              Ref.updateAndGet(reads, (count) => count + 1).pipe(
                Effect.map((count) =>
                  observedFacts({
                    basis: [
                      ...purchaseBasis,
                      fact('CATEGORY', categoryRef, 1),
                      fact('SET_COMPOSITION', composition.resourceRef, 1),
                      decodeBasis({
                        axisAllowances: [
                          {
                            allowanceRevision: change === 'ALLOWANCE' ? count : 1,
                            attributeDefinition: { resourceRef: attrDefRef, revision: 3 },
                          },
                        ],
                        role: 'VARIANT_AXIS',
                        source: { resourceRef: componentProduct, revision: 1 },
                        subject,
                      }),
                      decodeBasis({
                        role: 'PRODUCT_TYPE',
                        source: {
                          resourceRef: typeRef,
                          revision: 1,
                          revisionId:
                            change === 'TYPE_REVISION_ID' && count > 1
                              ? 'ffffffff-ffff-4fff-8fff-ffffffffffff'
                              : 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                        },
                        subject,
                      }),
                      decodeBasis({
                        role: 'INHERITED_VALUE',
                        source: { resourceRef: valueSetRef, revision: change === 'INHERITED_VALUE' ? count : 1 },
                        subject,
                      }),
                    ],
                    purpose: 'PRICING',
                    selection: setSelection,
                  }),
                ),
              ),
          };
          const result = yield* catalogSelectionEvidenceFromCurrentReader(currentBasis).assess({
            purpose: 'PRICING',
            selection: setSelection,
            validUntil: '2026-09-18T12:01:00.000Z',
          });
          expect(result.evidence).toMatchObject({ status: change === 'STABLE' ? 'VALID' : 'INDETERMINATE' });
          expect(result.sourceChanged).toBe(change === 'STABLE' ? undefined : true);
          if (change === 'STABLE') {
            expect(result.validity).toBeDefined();
          } else {
            expect(result.evidence).toMatchObject({
              reason: expect.stringContaining('source changed during evidence preparation'),
            });
            expect(result.validity).toBeUndefined();
          }
          expect(yield* Ref.get(reads)).toBe(2);
        }).pipe(withStandInDatabaseClock),
      );
    });
  }

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('revalidates PRICING when only a Product-specific allowance counter changes', () =>
      Effect.gen(function* allowanceOnlyChange() {
        const count = yield* Ref.make(0);
        const nonAxisBasis = purchaseBasis.filter(({ role }) => role !== 'VARIANT_AXIS');

        const reader = catalogSelectionEvidenceFromCurrentReader({
          read: () =>
            Ref.updateAndGet(count, (value) => value + 1).pipe(
              Effect.map((allowanceRevision) =>
                observedFacts({
                  basis: [
                    ...nonAxisBasis,
                    fact('CATEGORY', categoryRef, 1),
                    decodeBasis({
                      axisAllowances: [
                        { allowanceRevision, attributeDefinition: { resourceRef: attrDefRef, revision: 3 } },
                      ],
                      role: 'VARIANT_AXIS',
                      source: { resourceRef: productRef, revision: 3 },
                    }),
                  ],
                  purpose: 'PRICING',
                }),
              ),
            ),
        });
        const result = yield* reader.assess({ purpose: 'PRICING', selection, validUntil: '2026-09-18T12:01:00.000Z' });
        expect(result.evidence).toMatchObject({
          status: 'INDETERMINATE',
        });
        expect('validity' in result).toBe(false);
        expect(
          'basis' in result.evidence &&
            result.evidence.basis.find(({ role }) => role === 'VARIANT_AXIS')?.axisAllowances?.[0]?.allowanceRevision,
        ).toBe(2);
      }),
    );
  });

  it('issues the smallest complete PURCHASE_ACCEPTANCE basis with deciding value facts', () => {
    const result = assembleCatalogSelectionEvidence({
      current: observedFacts({
        basis: [
          ...purchaseBasis,
          fact('ATTRIBUTE_DEFINITION', attrDefRef, 8),
          fact('OTHER_CATALOG_FACT', valueSetRef, 9),
        ],
      }),
      purpose: 'PURCHASE_ACCEPTANCE',
      selection,
    });
    expect(result.evidence).toMatchObject({ status: 'VALID' });
    expect(result.missingRoles).toEqual([]);
    expect(result.validity).toBeUndefined();
    if (result.evidence.status !== 'VALID') {
      return;
    }
    expect(result.evidence.basis.map(({ role }) => role)).toEqual([
      'PRODUCT',
      'VARIANT',
      'PRODUCT_TYPE',
      'VARIANT_AXIS',
      'INHERITED_VALUE',
      'UNIT_RULE',
      'UNIT_TARGET_DIVISIBILITY',
      'ATTRIBUTE_DEFINITION',
      'OTHER_CATALOG_FACT',
    ]);
  });

  it('accepts a complete purchase basis without inherited values', () => {
    const result = assembleCatalogSelectionEvidence({
      current: observedFacts({ basis: purchaseBasis.filter(({ role }) => role !== 'INHERITED_VALUE') }),
      purpose: 'PURCHASE_ACCEPTANCE',
      selection,
    });
    expect(result.evidence).toMatchObject({ status: 'VALID' });
    expect(result.missingRoles).toEqual([]);
  });

  it('downgrades an incomplete VALID decision to INDETERMINATE naming the missing deciding roles', () => {
    const result = assembleCatalogSelectionEvidence({
      current: observedFacts({
        basis: purchaseBasis.filter(({ role }) => role !== 'UNIT_RULE' && role !== 'UNIT_TARGET_DIVISIBILITY'),
      }),
      purpose: 'PURCHASE_ACCEPTANCE',
      selection,
    });
    expect(result.evidence).toMatchObject({
      reason: expect.stringContaining('UNIT_RULE, UNIT_TARGET_DIVISIBILITY'),
      status: 'INDETERMINATE',
    });
    expect(result.missingRoles).toEqual(['UNIT_RULE', 'UNIT_TARGET_DIVISIBILITY']);
    expect(result.validity).toBeUndefined();
  });

  it('requires Category for Pricing of typed and confirmed-untyped Products and names it when absent', () => {
    const typeProofs = [
      fact('PRODUCT_TYPE', typeRef, 1),
      decodeBasis({
        provenance: 'CATALOG_OWNER_CONFIRMED_UNTYPED_DECISION',
        role: 'PRODUCT_TYPE_UNTYPED_DECISION',
        source: { resourceRef: productRef, revision: 1 },
      }),
    ];
    for (const typeProof of typeProofs) {
      const pricingBasis = [fact('PRODUCT', productRef, 4), fact('VARIANT', variantRef, 2), typeProof];
      const missing = assembleCatalogSelectionEvidence({
        current: observedFacts({ basis: pricingBasis, purpose: 'PRICING' }),
        purpose: 'PRICING',
        selection,
      });
      expect(missing.evidence).toMatchObject({
        reason: expect.stringContaining('CATEGORY'),
        status: 'INDETERMINATE',
      });
      expect(missing.missingRoles).toEqual(['CATEGORY']);
      expect(missing.validity).toBeUndefined();
      const complete = assembleCatalogSelectionEvidence({
        current: observedFacts({ basis: [...pricingBasis, fact('CATEGORY', categoryRef, 8)], purpose: 'PRICING' }),
        purpose: 'PRICING',
        selection,
      });
      expect(complete.evidence).toMatchObject({ status: 'VALID' });
      if (complete.evidence.status === 'VALID') {
        expect(complete.evidence.basis.map(({ role }) => role)).toEqual([
          'PRODUCT',
          'VARIANT',
          typeProof.role,
          'CATEGORY',
        ]);
      }
    }
  });

  it('never masks a materially proven INVALID behind an incomplete basis', () => {
    const result = assembleCatalogSelectionEvidence({
      current: observedFacts({
        basis: purchaseBasis.filter(({ role }) => role !== 'UNIT_RULE'),
        productLifecycle: 'RETIRED',
      }),
      purpose: 'PURCHASE_ACCEPTANCE',
      selection,
    });
    expect(result.evidence).toMatchObject({ status: 'INVALID' });
    expect(result.missingRoles).toEqual(['UNIT_RULE']);
    expect(result.validity).toBeUndefined();
  });

  it('carries a complete Configuration as a value without inventing a registry resource', () => {
    const configured = decodeSelection({
      configuration: {
        choices: [
          { attributeDefinition: { resourceRef: attrDefRef, revision: 5 }, choiceKey: 'mount', value: 'A' },
          { choiceKey: 'length', unit: { resourceRef: unitRef, revision: 7 }, value: '83' },
        ],
        definition: { resourceRef: configDefRef, revision: 3 },
        productRef,
        variantRef,
      },
      productRef,
      variantRef,
    });
    const result = assembleCatalogSelectionEvidence({
      current: observedFacts({
        basis: [
          ...purchaseBasis,
          fact('CONFIGURATION_DEFINITION', configDefRef, 3),
          fact('ATTRIBUTE_DEFINITION', attrDefRef, 5),
          fact('UNIT', unitRef, 7),
        ],
        selection: configured,
      }),
      purpose: 'PURCHASE_ACCEPTANCE',
      selection: configured,
    });
    expect(result.evidence).toMatchObject({ status: 'VALID' });
    expect(result.missingRoles).toEqual([]);
    if (result.evidence.status === 'VALID') {
      expect(result.evidence.basis.map(({ role }) => role)).toEqual([
        'PRODUCT',
        'VARIANT',
        'PRODUCT_TYPE',
        'VARIANT_AXIS',
        'INHERITED_VALUE',
        'UNIT_RULE',
        'UNIT_TARGET_DIVISIBILITY',
        'CONFIGURATION_DEFINITION',
        'ATTRIBUTE_DEFINITION',
        'UNIT',
      ]);
    }
    expect(JSON.stringify(result.evidence)).not.toContain('configurationRef');
    expect(JSON.stringify(result.evidence)).not.toContain('sku');
  });

  it('mints a time-bounded guarantee at t0 that no longer covers t1 and never reuses stale evidence', () => {
    const facts = observedFacts({ basis: purchaseBasis });
    const atT0 = assembleCatalogSelectionEvidence({
      current: facts,
      purpose: 'PURCHASE_ACCEPTANCE',
      requestedAt: assessedAt,
      selection,
      validUntil: '2026-09-18T13:00:00.000Z',
    });
    expect(atT0.evidence).toMatchObject({ assessedAt, status: 'VALID' });
    expect(atT0.validity).toBeDefined();
    const atT1 = assembleCatalogSelectionEvidence({
      current: facts,
      purpose: 'PURCHASE_ACCEPTANCE',
      requestedAt: '2026-09-18T14:00:00.000Z',
      selection,
      validUntil: '2026-09-18T13:00:00.000Z',
    });
    expect(atT1.validity).toBeUndefined();
    expect(atT1.evidence).toMatchObject({ assessedAt, status: 'VALID' });
  });

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('revalidates the exact source token before releasing a bounded attestation', () =>
      Effect.gen(function* stableSourceToken() {
        const reads = yield* Ref.make(0);
        const facts = observedFacts({ basis: purchaseBasis });
        const currentBasis = {
          read: () => Ref.updateAndGet(reads, (count) => count + 1).pipe(Effect.as(facts)),
        };
        const result = yield* catalogSelectionEvidenceFromCurrentReader(currentBasis).assess({
          purpose: 'PURCHASE_ACCEPTANCE',
          selection,
          validUntil: '2026-09-18T13:00:00.000Z',
        });
        expect(result.evidence).toMatchObject({ status: 'VALID' });
        if (!('basis' in result.evidence)) {
          return;
        }
        expect(result.validity).toMatchObject({ basis: result.evidence.basis });
        expect(yield* Ref.get(reads)).toBe(2);
      }),
    );

    suite.effect('fails closed when a deciding source changes between preparation and revalidation', () =>
      Effect.gen(function* changedSourceToken() {
        const reads = yield* Ref.make(0);
        const first = observedFacts({
          basis: [...purchaseBasis, fact('OTHER_CATALOG_FACT', valueSetRef, 9)],
        });
        const changed = observedFacts({
          basis: [...purchaseBasis, fact('OTHER_CATALOG_FACT', valueSetRef, 10)],
        });
        const currentBasis = {
          read: () =>
            Ref.getAndUpdate(reads, (count) => count + 1).pipe(Effect.map((count) => (count === 0 ? first : changed))),
        };
        const result = yield* catalogSelectionEvidenceFromCurrentReader(currentBasis).assess({
          purpose: 'PURCHASE_ACCEPTANCE',
          selection,
          validUntil: '2026-09-18T13:00:00.000Z',
        });
        expect(result.evidence).toMatchObject({
          reason: expect.stringContaining('source changed during evidence preparation'),
          status: 'INDETERMINATE',
        });
        expect(result.validity).toBeUndefined();
        expect(yield* Ref.get(reads)).toBe(2);
      }),
    );

    suite.effect('tells a stable INDETERMINATE apart from a source that changed under revalidation', () =>
      Effect.gen(function* stableIndeterminate() {
        const stable = yield* assessUnprovable('Unit proof is missing', 'Unit proof is missing');
        expect(stable.sourceChanged).toBeUndefined();
        // A sub-read that fails only on revalidation surfaces as a different decision.
        const changed = yield* assessUnprovable('Unit proof is missing', 'Unit source is unavailable');
        expect(changed.sourceChanged).toBe(true);
      }),
    );
  });

  it('fails closed to INDETERMINATE, with no validity, when the deciding basis is unavailable', () => {
    const unavailableFacts: CatalogSelectionCurrentFacts = {
      assessedAt,
      basis: [],
      purpose: 'PURCHASE_ACCEPTANCE',
      reason: 'Current Product Type assignment and rules are not owner-attested',
      selection,
      source: 'CATALOG_OWNER_CURRENT_READ',
      status: 'INDETERMINATE',
    };
    const result = assembleCatalogSelectionEvidence({
      current: unavailableFacts,
      purpose: 'PURCHASE_ACCEPTANCE',
      selection,
    });
    expect(result.evidence).toMatchObject({ status: 'INDETERMINATE' });
    expect(result.validity).toBeUndefined();
  });

  it('preserves matching injected owner evidence and types a mismatch as UNVERIFIABLE', () => {
    const injected = decodeInjected({
      evidenceId: 'pricing-evidence-1',
      observedAt: assessedAt,
      owner: 'PRICING',
      ownerRevision: {
        moduleId: 'commerce.pricing',
        resourceId: 'price-resource-1',
        resourceType: 'commerce.pricing.price',
        revision: 1,
        tenantId,
      },
      purpose: 'PRICING',
      selection,
    });
    const pricingBasis = [
      fact('PRODUCT', productRef, 4),
      fact('VARIANT', variantRef, 2),
      fact('PRODUCT_TYPE', typeRef, 1),
    ];
    const matching = assembleCatalogSelectionEvidence({
      current: observedFacts({ basis: pricingBasis, purpose: 'PRICING' }),
      injectedOwnerEvidence: injected,
      purpose: 'PRICING',
      selection,
    });
    expect(matching.ownerEvidence).toBe(injected);
    const otherSelection = decodeSelection({
      productRef,
      variantRef: ref('commerce.catalog.variant', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
    });
    const mismatched = assembleCatalogSelectionEvidence({
      current: observedFacts({ basis: pricingBasis, purpose: 'PRICING' }),
      injectedOwnerEvidence: injected,
      purpose: 'PRICING',
      selection: otherSelection,
    });
    expect(mismatched.ownerEvidence).toMatchObject({
      kind: 'UNVERIFIABLE_OWNER_EVIDENCE',
      owner: 'PRICING',
    });
  });

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('returns typed UNAVAILABLE instead of reusing a stale VALID when the owner read fails', () =>
      Effect.gen(function* unavailableOwnerRead() {
        // @ts-expect-error The mock implements only the failing owner read chain.
        const service = catalogSelectionEvidenceForScope(unavailableOwnerTransaction, scope);
        const result = yield* service.assess({ purpose: 'PURCHASE_ACCEPTANCE', selection });
        expect(result.evidence).toMatchObject({ kind: 'UNAVAILABLE' });
        expect(result.validity).toBeUndefined();
      }),
    );

    suite.effect(
      'answers every request of one call UNAVAILABLE when their rows cannot be loaded, unlike reading one at a time',
      () =>
        Effect.gen(function* oneFailingLoad() {
          const other = decodeSelection({
            productRef,
            variantRef: ref('commerce.catalog.variant', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'),
          });
          const requests = [selection, other].map((chosen) => ({
            purpose: 'PURCHASE_ACCEPTANCE' as const,
            selection: chosen,
          }));
          // One load serves every request of the call, so its failure leaves none of them assessed.
          // @ts-expect-error The mock implements only the failing owner read chain.
          const loaded = yield* catalogSelectionEvidenceForScope(unavailableOwnerTransaction, scope).assessMany(
            requests,
          );
          expect(loaded.map(({ evidence }) => evidence)).toMatchObject([
            { kind: 'UNAVAILABLE' },
            { kind: 'UNAVAILABLE' },
          ]);
          // Read one request at a time, only the request whose read fails is unavailable.
          const facts = observedFacts({ basis: purchaseBasis });
          const oneAtATime = yield* catalogSelectionEvidenceFromCurrentReader({
            read: ({ selection: asked }) =>
              asked.variantRef.resourceId === other.variantRef.resourceId
                ? Effect.fail(
                    new CatalogPersistenceUnavailable({
                      code: 'catalog_persistence_unavailable',
                      reason: 'unreadable',
                    }),
                  )
                : Effect.succeed(facts),
          }).assessMany(requests);
          expect(
            oneAtATime.map(({ evidence }) => ('kind' in evidence ? evidence.kind : evidence.status)),
          ).toStrictEqual(['VALID', 'UNAVAILABLE']);
        }),
    );

    suite.effect('fails a foreign Tenant selection closed before any read or write', () =>
      Effect.gen(function* foreignTenant() {
        const foreignSelection = decodeSelection({
          productRef: { ...productRef, tenantId: foreignTenantId },
          variantRef: { ...variantRef, tenantId: foreignTenantId },
        });
        // @ts-expect-error The mock must never be touched for a foreign Tenant selection.
        const service = catalogSelectionEvidenceForScope(untouchedTransaction, scope);
        const result = yield* service.assess({ purpose: 'PURCHASE_ACCEPTANCE', selection: foreignSelection });
        expect(result.evidence).toMatchObject({ status: 'INDETERMINATE' });
      }).pipe(withStandInDatabaseClock),
    );
  });
});
