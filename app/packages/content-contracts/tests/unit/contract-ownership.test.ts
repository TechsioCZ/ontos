import { describe, expect, it } from 'effect-rstest';

import packageJson from '../../package.json' with { type: 'json' };

/**
 * `scaffold:module-api` publishes a Read into this package only when its name is claimed here; an unclaimed name is
 * silently written into the deployment's own private `shared/` instead, where no consumer can import it.
 */
describe('Content contract ownership', () => {
  it('claims every published Content read for the commerce.content deployment', () => {
    expect(packageJson.ontosContractOwner).toEqual({
      appId: 'content',
      moduleApis: [
        'content-management-list',
        'content-management-detail',
        'content-history',
        'content-revision-preview',
        'content-selection-list',
        'content-external-domains',
        'published-content',
        'published-content-set',
        'content-changes',
        'published-wording',
        'content-media-current',
      ],
      moduleId: 'commerce.content',
      packageName: '@app/content',
    });
  });
});
