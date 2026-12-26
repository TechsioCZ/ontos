import { expect, it } from 'effect-rstest';

import { promotionManifest } from '../../vertical.manifest.ts';

/*
 * Promotion asks TAX one question (PO decision H4, #1957, #894, #1808): whether TAX stands behind the GROSS basis a
 * Pricing request carries. It is a declared operation of the manifest, made only by the Read Pricing asks, relaying the
 * requester as itself. A change to this list adds an admission Promotion to TAX and needs its security review. The
 * Pricing to Promotion pair itself is pinned by `pricing-delegation-surface.test.ts` and gains nothing.
 */
it('declares exactly one question to TAX: the verification of a GROSS basis, from the verify Read only', () => {
  const toTax = (promotionManifest.requirements?.operations ?? []).filter(
    ({ provider }) => provider.moduleId === 'commerce.tax',
  );
  expect(toTax.map(({ entrypointKey, key, provider }) => [key, entrypointKey, provider.entrypointKey])).toStrictEqual([
    [
      'commerce.promotion.requirement.verify-promotion-proof-gross-basis',
      'commerce.promotion.api.verify-promotion-proof',
      'commerce.tax.api.purchase-purpose-gross-basis-verification',
    ],
  ]);
  // The requester is relayed as itself: TAX decides for the Storefront workload Promotion acts for.
  expect(toTax.map((operation) => ('callers' in operation ? operation.callers : undefined))).toStrictEqual([
    [{ kind: 'person', legalEntityScope: 'subject' }],
  ]);
});
