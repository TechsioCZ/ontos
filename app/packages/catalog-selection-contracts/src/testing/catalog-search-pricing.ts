import { DateTime } from 'effect';

const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
export const makeCatalogSearchPricingWire = (input: {
  readonly amount: '1' | '2';
  readonly assessedAt: DateTime.Utc;
  readonly tenantId: string;
  readonly validUntil: DateTime.Utc;
}) => {
  const { amount, tenantId } = input;
  const assessedAt = DateTime.formatIso(input.assessedAt);
  const validUntil = DateTime.formatIso(input.validUntil);
  const ref = (type: string, n: number) => ({
    moduleId: 'commerce.catalog',
    resourceId: id(n),
    resourceType: `commerce.catalog.${type}`,
    tenantId,
  });
  const productRef = ref('product', 2);
  const variantRef = ref('variant', 3);
  const unitRef = ref('product-unit', 4);
  const optionRef = ref('package-definition', 5);
  const expectedBasis = {
    incarnation: id(6),
    inventoryEpoch: '1',
    locale: 'cs-CZ',
    schemaVersion: '1',
    sourceEpoch: '2',
    tenantId,
  };
  const contentRevision = { resourceRef: optionRef, revision: 7 };
  const fact = (role: string, resourceRef: typeof productRef, revision = 1) => ({
    role,
    source: { resourceRef, revision },
  });
  const pair = (packaged: boolean) => {
    const targetRef = packaged ? optionRef : variantRef;
    const form = { productRef, variantRef };
    const selection = packaged ? { ...form, packageOption: { contentRevision, optionRef } } : form;
    const quantityBasis = { targetDivisibilityRevision: 1, targetRef, unitRef, unitRuleRevision: 1 };
    const choice = { quantityBasis, selection, variantRevision: 2 };
    const evidence = {
      assessedAt,
      basis: [
        fact('PRODUCT', productRef),
        fact('VARIANT', variantRef, 2),
        fact('PRODUCT_TYPE', ref('product-type', 7)),
        { ...fact('VARIANT_AXIS', productRef), axisAllowances: [] },
        fact('CATEGORY', ref('product-category', 8)),
        fact('UNIT_RULE', unitRef),
        fact('UNIT_TARGET_DIVISIBILITY', targetRef),
        ...(packaged ? [fact('PACKAGE_CONTENT', optionRef, 7), fact('PACKAGE_OPTION_ROLE', optionRef, 4)] : []),
      ],
      membership: {
        attestationId: 'membership',
        observedAt: assessedAt,
        productRef,
        source: 'CATALOG_OWNER_CURRENT_READ',
        variant: { resourceRef: variantRef, revision: 2 },
      },
      purpose: 'PRICING',
      selection,
      status: 'VALID',
      validUntil,
    };
    const handoff = {
      completeness: {
        nextApplicabilityBoundary: validUntil,
        observedAt: assessedAt,
        ownerRevision: 'r',
        scope: {
          kind: 'EXACT_PREDICATE',
          predicateRef: `commerce.catalog.quantity-preparation:${targetRef.resourceId}:PRICING:${amount}`,
        },
      },
      divisible: false,
      equivalentSelectionKey: targetRef.resourceId,
      evidence,
      hierarchyRevision: 'h',
      ownerRevision: 'r',
      quantity: {
        changed: false,
        notice: null,
        requested: amount,
        resulting: amount,
        rounding: 'UP',
        status: 'VALID',
        step: '1',
        targetId: targetRef.resourceId,
        tenantId,
        unitId: unitRef.resourceId,
        unitRuleRevision: 1,
      },
      quantityBasis,
      selection,
      status: 'READY',
      unitRef,
    };
    return { choice, handoff };
  };
  const bare = pair(false);
  const packaged = pair(true);
  const pack = {
    choice: { ...packaged.choice, packageRoleRevision: 4 },
    handoff: {
      ...packaged.handoff,
      packageContent: { amount: amount === '1' ? '10' : '20', path: [contentRevision], status: 'VALID', unitRef },
      packageRevision: { amount: '10', form: { productRef, variantRef }, reference: contentRevision, unitRef },
    },
  };
  const group = { productRef, productRevision: 1, selections: [bare.choice, pack.choice] };
  const request = { amount, expectedBasis, productRefs: [productRef] };
  const response = {
    basis: expectedBasis,
    handoffs: [bare.handoff, pack.handoff],
    kind: 'verified',
    products: [group],
  };
  return {
    bare,
    expectedBasis,
    fact,
    group,
    id,
    optionRef,
    pack,
    productRef,
    ref,
    request,
    response,
    unitRef,
    validUntil,
    variantRef,
  };
};
