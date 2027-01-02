import {
  HOMEPAGE_SECTIONS_PREVIEW_READ,
  HOMEPAGE_SECTIONS_READ,
  HOMEPAGE_SECTION_VARIANTS_READ,
  MANAGE_HOMEPAGE_SECTIONS_ACTION,
  RESOLVED_HOMEPAGE_SECTIONS_READ,
} from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { HomepageSectionSettingsSchema } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import { Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HomepageSectionVariantsApi } from '../../shared/apis/homepage-section-variants.ts';
import { HomepageSectionsPreviewApi } from '../../shared/apis/homepage-sections-preview.ts';
import { HomepageSectionsApi } from '../../shared/apis/homepage-sections.ts';
import { manageHomepageSectionsActionGroupDefinition } from '../../shared/apis/manage-homepage-sections-action.ts';
import { ResolvedHomepageSectionsApi } from '../../shared/apis/resolved-homepage-sections.ts';
import { merchandiseRuntimeDeclaration } from '../../vertical.runtime-declaration.ts';

it('registers the homepage section operations under the names their callers use', () => {
  const { actions, reads = [] } = merchandiseRuntimeDeclaration;
  expect(actions.map(({ descriptor }) => descriptor.actionKey)).toContain(MANAGE_HOMEPAGE_SECTIONS_ACTION.key);
  expect(manageHomepageSectionsActionGroupDefinition.endpoints.execute.path).toBe(MANAGE_HOMEPAGE_SECTIONS_ACTION.path);
  for (const [contract, endpoint] of [
    [HOMEPAGE_SECTIONS_READ, HomepageSectionsApi.groups.homepageSections.endpoints.execute],
    [HOMEPAGE_SECTION_VARIANTS_READ, HomepageSectionVariantsApi.groups.homepageSectionVariants.endpoints.execute],
    [HOMEPAGE_SECTIONS_PREVIEW_READ, HomepageSectionsPreviewApi.groups.homepageSectionsPreview.endpoints.execute],
    [RESOLVED_HOMEPAGE_SECTIONS_READ, ResolvedHomepageSectionsApi.groups.resolvedHomepageSections.endpoints.execute],
  ] as const) {
    expect(reads.map(({ descriptor }) => descriptor.readKey)).toContain(contract.key);
    expect(endpoint.path).toBe(contract.path);
  }
});

const item = (position: number, variantId: string) => ({ position, variant: { productId: 'p', variantId } });

it('refuses a variant or a position used twice and a pin behind the last card', () => {
  const accepts = (...items: readonly ReturnType<typeof item>[]) =>
    Exit.isSuccess(
      Schema.decodeUnknownExit(HomepageSectionSettingsSchema)({
        domains: ['akros-storefront'],
        maximumCards: 2,
        name: 'Tipy',
        selection: { automatic: { filters: {}, sort: { by: 'newest' } }, items, mode: 'combined' },
        validity: {},
      }),
    );
  expect(accepts(item(1, 'a'), item(2, 'b'))).toBe(true);
  expect(accepts(item(1, 'a'), item(2, 'a'))).toBe(false);
  expect(accepts(item(1, 'a'), item(1, 'b'))).toBe(false);
  expect(accepts(item(3, 'a'))).toBe(false);
});
