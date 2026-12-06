import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { ContentScope } from '@app/content-contracts/scope';
import { describe, expect, it } from 'effect-rstest';

import { isSelectable } from '../../src/domain/selection-rules.ts';

const tenant: ContentScope = { kind: 'TENANT' };
const b2c: ContentScope = { channel: 'B2C', kind: 'CHANNEL' };
const b2b: ContentScope = { channel: 'B2B', kind: 'CHANNEL' };
const shopCz: ContentScope = {
  channel: 'B2C',
  kind: 'STOREFRONT',
  storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
};
const shopSk: ContentScope = {
  channel: 'B2C',
  kind: 'STOREFRONT',
  storefrontAppId: StorefrontApplicationIdSchema.make('shop-sk'),
};
const shopB2b: ContentScope = {
  channel: 'B2B',
  kind: 'STOREFRONT',
  storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
};

const product = 'commerce.catalog.product|00000000-0000-4000-8000-000000000001';
const variant = { language: 'cs', scope: tenant, subjectKey: '' };
const key = { language: 'cs', subjectKey: '', target: tenant };

const SCOPES = [tenant, b2c, b2b, shopCz, shopSk, shopB2b] as const;

/** Which targets a variant of each scope may be selected for. */
const COVERAGE: readonly (readonly [scope: ContentScope, covered: readonly ContentScope[]])[] = [
  [tenant, SCOPES],
  [b2c, [b2c, shopCz, shopSk]],
  [b2b, [b2b, shopB2b]],
  [shopCz, [shopCz]],
  [shopSk, [shopSk]],
  [shopB2b, [shopB2b]],
];

describe('Content selection write rules', () => {
  it.each(COVERAGE)('lets a variant of scope %j be selected only where it fits', (scope, covered) => {
    const fitting = new Set(covered);
    expect(SCOPES.map((target) => isSelectable({ ...variant, scope }, { ...key, target }))).toEqual(
      SCOPES.map((target) => fitting.has(target)),
    );
  });

  it('never selects another language', () => {
    expect(isSelectable(variant, { ...key, language: 'de' })).toBe(false);
    expect(isSelectable({ ...variant, language: 'cs-CZ' }, key)).toBe(false);
  });

  it('selects a Content with a subject only for the same subject, and one without only for a use without', () => {
    expect(isSelectable({ ...variant, subjectKey: product }, { ...key, subjectKey: product })).toBe(true);
    expect(isSelectable({ ...variant, subjectKey: product }, key)).toBe(false);
    expect(isSelectable(variant, { ...key, subjectKey: product })).toBe(false);
  });
});
