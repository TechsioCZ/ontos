import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { changeSelectionAction } from '../../src/actions/change-selection.action.ts';
import { createContentAction } from '../../src/actions/create-content.action.ts';
import { createVariantAction } from '../../src/actions/create-variant.action.ts';
import { publishRevisionAction } from '../../src/actions/publish-revision.action.ts';
import { renameContentAction } from '../../src/actions/rename-content.action.ts';
import { saveRevisionAction } from '../../src/actions/save-revision.action.ts';
import { withdrawPublicationAction } from '../../src/actions/withdraw-publication.action.ts';
import { contentChangesCalls, contentChangesRead } from '../../src/api/content-changes.read.ts';
import { contentExternalDomainsRead } from '../../src/api/content-external-domains.read.ts';
import { contentHistoryRead } from '../../src/api/content-history.read.ts';
import { contentManagementDetailRead } from '../../src/api/content-management-detail.read.ts';
import { contentManagementListRead } from '../../src/api/content-management-list.read.ts';
import { contentMediaCurrentRead } from '../../src/api/content-media-current.read.ts';
import { contentRevisionPreviewRead } from '../../src/api/content-revision-preview.read.ts';
import { contentSelectionListRead } from '../../src/api/content-selection-list.read.ts';
import { publishedContentSetCalls, publishedContentSetRead } from '../../src/api/published-content-set.read.ts';
import { publishedContentCalls, publishedContentRead } from '../../src/api/published-content.read.ts';
import { publishedWordingRead } from '../../src/api/published-wording.read.ts';

/** Every staff read, with the capability and record selector design section 7 gives it. */
const READS = [
  [contentManagementListRead, 'commerce.content.content.list', []],
  [contentManagementDetailRead, 'commerce.content.content.read', ['all']],
  [contentRevisionPreviewRead, 'commerce.content.revision.preview', ['all']],
  [contentHistoryRead, 'commerce.content.history.read', ['all']],
  [contentSelectionListRead, 'commerce.content.selection.read', []],
  [contentExternalDomainsRead, 'commerce.content.external-domain.read', []],
  [publishedWordingRead, 'commerce.content.wording.read', ['all']],
] as const;

/** The reads a consumer of published Content uses. */
const PUBLIC_READS = [
  [publishedContentRead, 'commerce.content.published.read'],
  [publishedContentSetRead, 'commerce.content.published-set.read'],
  [contentChangesRead, 'commerce.content.published-changes.read'],
] as const;

const ACTIONS = [
  createContentAction,
  renameContentAction,
  createVariantAction,
  saveRevisionAction,
  changeSelectionAction,
  publishRevisionAction,
  withdrawPublicationAction,
] as const;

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

describe('Content staff read declarations', () => {
  it('protects each staff read with its own sensitive capability at Tenant level, for no workload', () => {
    expect(
      READS.map(([{ descriptor }]) => {
        const { key, risk, selectors } = descriptor.accessDeclaration ?? {};
        return {
          // No storefront or other workload is admitted to a draft, its history or the editorial lists.
          admitsWorkload: descriptor.accessWorkload !== undefined || descriptor.accessActor !== undefined,
          authorization: descriptor.entrypoint.authorization.kind,
          key,
          legalEntityScope: descriptor.legalEntityScope,
          risk,
          selectors,
        };
      }),
    ).toEqual(
      READS.map(([, key, selectors]) => ({
        admitsWorkload: false,
        authorization: 'protected',
        key,
        legalEntityScope: 'forbidden',
        risk: 'sensitive',
        selectors,
      })),
    );
  });

  it('reuses no capability or entrypoint key across the Actions and reads', () => {
    const entrypoints = [
      ...ACTIONS.map(({ descriptor }) => descriptor),
      ...READS.map(([{ descriptor }]) => descriptor),
      ...PUBLIC_READS.map(([{ descriptor }]) => descriptor),
      contentMediaCurrentRead.descriptor,
    ];
    for (const keys of [
      entrypoints.map(({ accessDeclaration }) => accessDeclaration?.key),
      entrypoints.map(({ entrypoint }) => entrypoint.entrypointKey),
    ]) {
      expect(new Set(keys).size).toBe(entrypoints.length);
    }
  });

  it('decides a record read on exactly the record it returns, and a list on the capability alone', () => {
    expect(
      contentRevisionPreviewRead.descriptor.accessTarget?.({ contentId, revisionId: contentId, variantId }, scope),
    ).toEqual({ moduleKey: 'commerce.content', recordKey: variantId });
    for (const read of [contentHistoryRead, contentManagementDetailRead]) {
      expect(read.descriptor.accessTarget?.({ contentId }, scope)).toEqual({
        moduleKey: 'commerce.content',
        recordKey: contentId,
      });
    }
    // The wording of one variant is decided on that variant, whatever revision or moment is asked for.
    expect(publishedWordingRead.descriptor.accessTarget?.({ atPosition: 1, contentId, variantId }, scope)).toEqual({
      moduleKey: 'commerce.content',
      recordKey: variantId,
    });
    expect(contentManagementListRead.descriptor.accessTarget).toBeUndefined();
    expect(contentSelectionListRead.descriptor.accessTarget).toBeUndefined();
    expect(contentExternalDomainsRead.descriptor.accessTarget).toBeUndefined();
  });
});

describe('Content media read declaration', () => {
  it('admits a person only, on the named variant, with the company the person selected for Core to narrow by', () => {
    const { descriptor } = contentMediaCurrentRead;
    const { key, risk, selectors } = descriptor.accessDeclaration ?? {};
    expect({
      // No storefront or other workload and no relaying module may learn anything about a placed file.
      admitsMachine: descriptor.accessWorkload !== undefined || descriptor.accessActor !== undefined,
      authorization: descriptor.entrypoint.authorization.kind,
      key,
      legalEntityScope: descriptor.legalEntityScope,
      risk,
      selectors,
    }).toEqual({
      admitsMachine: false,
      authorization: 'protected',
      key: 'commerce.content.media.read',
      legalEntityScope: 'optional',
      risk: 'sensitive',
      selectors: ['all'],
    });
    expect(descriptor.accessTarget?.({ contentId, context: {}, variantId }, scope)).toEqual({
      moduleKey: 'commerce.content',
      recordKey: variantId,
    });
  });
});

const storefrontCall = (read: string) => [
  'storefrontCurrent',
  `commerce.content.requirement.${read}-storefront-current`,
];

describe('Content public read declarations', () => {
  it('protects each public read, never anonymously, for the storefront client and the build of Channel Publication', () => {
    expect(
      PUBLIC_READS.map(([{ descriptor }]) => {
        const { key, selectors } = descriptor.accessDeclaration ?? {};
        const { callers, subject, subjectWorkloads } = descriptor.accessActor ?? {};
        return {
          authorization: descriptor.entrypoint.authorization.kind,
          // Core admits a registered delivery only on a declared workload; the read itself refuses any other holder.
          directWorkloads: descriptor.accessWorkload?.workloads,
          key,
          legalEntityScope: descriptor.legalEntityScope,
          relayedBy: callers,
          relayedSubject: subject,
          relayedWorkloads: subjectWorkloads,
          selectors,
        };
      }),
    ).toEqual(
      PUBLIC_READS.map(([, key]) => ({
        authorization: 'protected',
        directWorkloads: ['commerce.channel-publication.owner-reads'],
        key,
        // A company is carried only by the storefront client reading a channel or Storefront context.
        legalEntityScope: 'optional',
        relayedBy: ['commerce-storefront-api'],
        relayedSubject: 'identity',
        relayedWorkloads: ['commerce.storefront-client'],
        selectors: [],
      })),
    );
  });

  it('declares, for each public read, the one Storefront call, and Core Media for the published text alone', () => {
    expect(
      [publishedContentCalls, publishedContentSetCalls, contentChangesCalls].map((calls) =>
        Object.entries(calls).map(([name, declared]) => [name, declared.requirementKey]),
      ),
    ).toEqual([
      [['publicUse', 'commerce.content.requirement.core-media-public-use'], storefrontCall('published-content')],
      [storefrontCall('published-content-set')],
      [storefrontCall('content-changes')],
    ]);
  });
});
