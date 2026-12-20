import { expect, it } from 'effect-rstest';

import { createProcessingPurposeAction } from '../../src/actions/create-processing-purpose.action.ts';
import { privacyManifest } from '../../vertical.manifest.ts';

it('requires one tenant-scoped protected Action carrier and preserves inactive module state', () => {
  expect(createProcessingPurposeAction.descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
  expect(createProcessingPurposeAction.descriptor.accessDeclaration).toMatchObject({
    key: 'privacy.core.processing-purpose.create',
    kind: 'action',
    selectors: [],
  });
  expect(createProcessingPurposeAction.descriptor.legalEntityScope).toBe('required');
  expect(privacyManifest.activation.scope).toBe('tenant');
  expect(privacyManifest.activation.defaultState).toBe('inactive');
});
