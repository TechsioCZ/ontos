import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { ContentScope } from '@app/content-contracts/scope';
import { describe, expect, it } from 'effect-rstest';

import { resolveUse } from '../../src/domain/resolution.ts';
import type { Determination, Resolution, ResolutionInput, VariantPublication } from '../../src/domain/resolution.ts';

const aboutUs = 'content-about-us';
const other = 'content-other';

const tenant: ContentScope = { kind: 'TENANT' };
const channel: ContentScope = { channel: 'B2C', kind: 'CHANNEL' };
const storefront: ContentScope = {
  channel: 'B2C',
  kind: 'STOREFRONT',
  storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz'),
};

const published: VariantPublication = { revisionId: 'revision-2', state: 'PUBLISHED' };
const draftOnly: VariantPublication = { state: 'NEVER_PUBLISHED' };
const withdrawn: VariantPublication = { state: 'WITHDRAWN' };

const selected = { contentId: aboutUs, variantId: 'variant-a' };
const elsewhereSelected = { contentId: other, variantId: 'variant-b' };

const variant = (
  publication: VariantPublication = published,
  target: ContentScope = tenant,
  ids = selected,
): Determination => ({ choice: 'VARIANT', target, variant: { ...ids, publication } });
const none = (target: ContentScope = tenant): Determination => ({ choice: 'NONE', target });
const unset = (target: ContentScope = tenant): Determination => ({ choice: 'UNSET', target });

const read = (input: Partial<ResolutionInput>): Resolution =>
  resolveUse({ determinations: [], language: 'cs', target: tenant, ...input });

const expecting = (
  variants?: readonly { readonly language: string; readonly publicationState: VariantPublication['state'] }[],
) => ({ content: variants === undefined ? undefined : { variants }, contentId: aboutUs });

const publishedIn = (language: string) => ({ language, publicationState: 'PUBLISHED' as const });

/** One entry per row of the truth table, in the table's order. */
const TABLE: readonly (readonly [row: string, input: Partial<ResolutionInput>, outcome: Resolution])[] = [
  [
    '1 the storefront cannot be verified now',
    { determinations: [variant(published, storefront)], storefront: 'OWNER_UNAVAILABLE', target: storefront },
    { outcome: 'OWNER_UNAVAILABLE' },
  ],
  [
    '1 a storefront context nobody verified',
    { determinations: [variant(published, storefront)], target: storefront },
    { outcome: 'OWNER_UNAVAILABLE' },
  ],
  [
    '2 the storefront is unknown, not current or does not allow the channel',
    { determinations: [variant(published, storefront)], storefront: 'NOT_ELIGIBLE', target: storefront },
    { outcome: 'NOT_FOUND' },
  ],
  [
    '2 the owner does not confirm the channel for the storefront client that asks',
    { determinations: [variant(published, channel)], storefront: 'NOT_ELIGIBLE', target: channel },
    { outcome: 'NOT_FOUND' },
  ],
  [
    '3 the expected Content does not exist in the Tenant',
    { determinations: [variant()], expected: expecting() },
    { outcome: 'NOT_FOUND' },
  ],
  [
    '4 the expected Content was published only in another language',
    { expected: expecting([publishedIn('cs')]), language: 'de' },
    { outcome: 'LANGUAGE_MISSING' },
  ],
  [
    '4 a withdrawn publication in another language still counts as published once',
    { expected: expecting([{ language: 'cs', publicationState: 'WITHDRAWN' }]), language: 'de' },
    { outcome: 'LANGUAGE_MISSING' },
  ],
  [
    '5 nothing was determined although published variants exist',
    { expected: expecting([publishedIn('cs')]) },
    { outcome: 'NO_SELECTION' },
  ],
  ['5 nothing was determined and nothing was expected', {}, { outcome: 'NO_SELECTION' }],
  [
    '5 unpublished drafts in another language are not revealed',
    { expected: expecting([{ language: 'cs', publicationState: 'NEVER_PUBLISHED' }]), language: 'de' },
    { outcome: 'NO_SELECTION' },
  ],
  ['5 a removed determination is none', { determinations: [unset()] }, { outcome: 'NO_SELECTION' }],
  [
    '6 two determinations name different variants',
    { determinations: [variant(), variant(published, tenant, elsewhereSelected)] },
    { outcome: 'CONFIGURATION_CONFLICT' },
  ],
  [
    '6 one determination names a variant and one names none',
    { determinations: [variant(), none()] },
    { outcome: 'CONFIGURATION_CONFLICT' },
  ],
  ['7 the Tenant determined none', { determinations: [none()] }, { outcome: 'NO_SELECTION' }],
  [
    '8 the selected variant belongs to another Content than expected',
    {
      determinations: [variant(published, tenant, elsewhereSelected)],
      expected: expecting([publishedIn('cs')]),
    },
    { outcome: 'NO_SELECTION' },
  ],
  [
    '9 the selected variant has only drafts',
    { determinations: [variant(draftOnly)] },
    { outcome: 'SELECTED_NOT_PUBLISHED', ...selected },
  ],
  [
    '9 the selected German variant has no published text, whatever Czech holds',
    { determinations: [variant(draftOnly)], expected: expecting([publishedIn('cs')]), language: 'de' },
    { outcome: 'SELECTED_NOT_PUBLISHED', ...selected },
  ],
  [
    '10 the selected variant was withdrawn',
    { determinations: [variant(withdrawn)] },
    { outcome: 'SELECTED_WITHDRAWN', ...selected },
  ],
  [
    '11 the selected variant is published',
    { determinations: [variant()], expected: expecting([publishedIn('cs')]) },
    { outcome: 'PUBLISHED', revisionId: 'revision-2', ...selected },
  ],
  [
    '11 an eligible storefront reads its own determination',
    { determinations: [variant(published, storefront)], storefront: 'ELIGIBLE', target: storefront },
    { outcome: 'PUBLISHED', revisionId: 'revision-2', ...selected },
  ],
  [
    '11 agreeing determinations are one',
    { determinations: [variant(), variant(), unset()] },
    { outcome: 'PUBLISHED', revisionId: 'revision-2', ...selected },
  ],
];

/** Every pair of distinct exact targets: a determination for one never answers a context of the other. */
const TARGETS: readonly ContentScope[] = [
  tenant,
  channel,
  { channel: 'B2B', kind: 'CHANNEL' },
  storefront,
  { channel: 'B2B', kind: 'STOREFRONT', storefrontAppId: StorefrontApplicationIdSchema.make('shop-cz') },
  { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: StorefrontApplicationIdSchema.make('shop-sk') },
];

describe('Content use resolution', () => {
  it.each(TABLE)('row %s', (_row, input, outcome) => {
    expect(read(input)).toEqual(outcome);
  });

  it.each(TARGETS.map((target, index) => [index, target] as const))(
    'reads only the exact target of context %s',
    (index, target) => {
      const elsewhere = TARGETS.filter((_target, position) => position !== index).map((otherTarget) =>
        variant(published, otherTarget),
      );
      expect(read({ determinations: elsewhere, storefront: 'ELIGIBLE', target })).toEqual({ outcome: 'NO_SELECTION' });
      expect(
        read({ determinations: [...elsewhere, variant(withdrawn, target)], storefront: 'ELIGIBLE', target }),
      ).toEqual({ outcome: 'SELECTED_WITHDRAWN', ...selected });
    },
  );

  it('never lets order, recency or another published variant decide', () => {
    const first = variant();
    const second = variant(published, tenant, { contentId: aboutUs, variantId: 'variant-b' });
    expect(read({ determinations: [first, second] })).toEqual(read({ determinations: [second, first] }));
  });
});
