import { CATALOG_DOCUMENT_READER } from '@app/core-runtime/media/linked-owner';
import { expect, it } from 'effect-rstest';

import { catalogDocumentCurrentRead } from '../../src/api/catalog-document-current.read.ts';
import { catalogRuntimeManifest } from '../../vertical.runtime-declaration.ts';

it('pins the direct Media read to the same scope-wide decision as the owner document read', () => {
  const { descriptor } = catalogDocumentCurrentRead;
  expect(descriptor).toMatchObject(CATALOG_DOCUMENT_READER);
  expect(descriptor.accessDeclaration).toEqual(CATALOG_DOCUMENT_READER.accessDeclaration);
  expect(descriptor.policies).toEqual([]);
  expect(descriptor.accessOwnerFacts).toBeUndefined();
  expect(descriptor.accessTarget).toBeUndefined();
});

it('relays only the requesting person and their selected company to Core Media', () => {
  const { descriptor } = catalogDocumentCurrentRead;
  expect(descriptor.legalEntityScope).toBe('optional');
  const requirement = catalogRuntimeManifest.requirements?.operations.find(
    ({ key }) => key === 'commerce.catalog.requirement.core-media-current',
  );
  expect(requirement).toMatchObject({
    callers: [{ kind: 'person', legalEntityScope: 'subject' }],
    entrypointKey: descriptor.entrypoint.entrypointKey,
    provider: { entrypointKey: 'core.media.api.asset-current', moduleId: 'core.media' },
  });
});
