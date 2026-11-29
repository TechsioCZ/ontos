import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { contentHistoryRead } from '../../src/api/content-history.read.ts';
import { contentRevisionPreviewRead } from '../../src/api/content-revision-preview.read.ts';

const READS = [contentRevisionPreviewRead, contentHistoryRead] as const;

const contentId = '00000000-0000-4000-8000-000000000001';
const variantId = '00000000-0000-4000-8000-000000000002';
const scope = {
  ...Schema.decodeSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:content-declaration-tests:run:1',
    authMethod: 'system',
    principalId: '00000000-0000-4000-8000-000000000004',
    tenantId: '00000000-0000-4000-8000-000000000003',
  }),
  correlationId: 'content-declaration-tests',
};

describe('Content lifecycle read declarations', () => {
  it('protects each staff read with its own sensitive record-scoped capability at Tenant level', () => {
    expect(
      READS.map(({ descriptor }) => {
        const { key, risk, selectors } = descriptor.accessDeclaration ?? {};
        return {
          // No storefront or other workload is admitted to a draft or its history.
          admitsWorkload: descriptor.accessWorkload !== undefined,
          authorization: descriptor.entrypoint.authorization.kind,
          key,
          legalEntityScope: descriptor.legalEntityScope,
          risk,
          selectors,
        };
      }),
    ).toEqual(
      ['commerce.content.revision.preview', 'commerce.content.history.read'].map((key) => ({
        admitsWorkload: false,
        authorization: 'protected',
        key,
        legalEntityScope: 'forbidden',
        risk: 'sensitive',
        selectors: ['all'],
      })),
    );
  });

  it('decides a preview on the exact variant and a history on the Content', () => {
    expect(
      contentRevisionPreviewRead.descriptor.accessTarget?.({ contentId, revisionId: contentId, variantId }, scope),
    ).toEqual({ moduleKey: 'commerce.content', recordKey: variantId });
    expect(contentHistoryRead.descriptor.accessTarget?.({ contentId }, scope)).toEqual({
      moduleKey: 'commerce.content',
      recordKey: contentId,
    });
  });
});
