import { coreOperations } from '@app/core-runtime/sdk/core';
import { describe, expect, it } from 'effect-rstest';

import { contentManifest } from '../../vertical.manifest.ts';

const FORBIDDEN_MODULE_IDS = new Set([
  'commerce.pricing',
  'commerce.availability',
  'commerce.assortment',
  'commerce.inventory',
  'commerce.catalog',
  'privacy.core',
]);

describe('Content owner dependency guard', () => {
  it('declares only the current-asset and public-use Core Media reads', () => {
    const { provider, route } = coreOperations.assetCurrent;
    expect(route).toMatchObject({ path: '/core/operations/asset-current' });
    expect(provider.entrypointKey).toBe('core.media.api.asset-current');
    expect(
      contentManifest.requirements?.operations
        .filter(({ provider: asked }) => asked.moduleId.startsWith('core.'))
        .map(({ callers, key, provider: asked }) => ({ asked, callers, key })),
    ).toEqual([
      {
        asked: { ...provider },
        callers: [{ kind: 'person', legalEntityScope: 'subject' }],
        key: 'commerce.content.requirement.core-media-current',
      },
      {
        asked: { ...coreOperations.assetPublicUse.provider },
        key: 'commerce.content.requirement.core-media-public-use',
      },
    ]);
    expect(contentManifest.publicSurface.shellContributions.mediaAttachments).toEqual([]);
    expect(Object.keys(contentManifest.publicSurface.api).filter((name) => name.includes('media'))).toEqual([
      'content-media-current',
    ]);
  });

  it('declares exactly one Storefront Registry call, the current Storefront application read', () => {
    expect(
      contentManifest.requirements?.operations
        .filter(({ provider }) => provider.moduleId === 'commerce.storefront-registry')
        .map(({ callers, entrypointKey, key, provider }) => ({ callers, entrypointKey, key, provider })),
    ).toEqual(
      [
        ['commerce.content.change-selection', 'change-selection'],
        ['commerce.content.api.content-changes', 'content-changes'],
        ['commerce.content.api.content-media-current', 'content-media'],
        ['commerce.content.api.published-content', 'published-content'],
        ['commerce.content.api.published-content-set', 'published-content-set'],
      ].map(([entrypointKey, name]) => ({
        // The requester themselves, with no company: Content's records carry none. The reads Channel Publication's build
        // is admitted to also ask as that registered build.
        callers: [
          { kind: 'person', legalEntityScope: 'tenant' },
          ...(['content-changes', 'published-content', 'published-content-set'].includes(name ?? '')
            ? [
                {
                  declarationKey: 'commerce.storefront-registry.storefront-application.read-current',
                  kind: 'registered',
                  legalEntityScope: 'tenant',
                  pinPrincipal: false,
                },
              ]
            : []),
        ],
        entrypointKey,
        key: `commerce.content.requirement.${name}-storefront-current`,
        provider: {
          entrypointKey: 'commerce.storefront-registry.api.current-storefront-application',
          moduleId: 'commerce.storefront-registry',
          schemaVersion: '1',
        },
      })),
    );
  });

  it('declares no operation requirement on those owners', () => {
    const owners = contentManifest.requirements?.operations.map(({ provider }) => provider.moduleId);
    expect(owners?.filter((id) => FORBIDDEN_MODULE_IDS.has(id))).toEqual([]);
  });
});
