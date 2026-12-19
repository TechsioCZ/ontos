import { Effect } from 'effect';
import { randomUUID } from 'node:crypto';

import {
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
} from '../../shared/action-contracts.ts';
import { acceptedBody } from './production-http.fixture.ts';
import type { ContentResponse, ContentTenant, MountedContent } from './production-http.fixture.ts';

type Principal = ContentTenant['manager'];

/** A Czech page with one published revision, created through the public Actions only. */
export const publishedPage = Effect.fn('ContentTest.publishedPage')(function* publishedPage(
  { post }: MountedContent,
  principal: Principal,
) {
  const title = `Title ${randomUUID()}`;
  const { contentId } = yield* acceptedBody(
    CreateContentResultSchema,
    yield* post(principal, 'create-content', { internalName: 'Page', kind: 'PAGE' }),
  );
  const { variantId } = yield* acceptedBody(
    CreateVariantResultSchema,
    yield* post(principal, 'create-variant', { contentId, language: 'cs', scope: { kind: 'TENANT' } }),
  );
  const { revisionId } = yield* acceptedBody(
    SaveRevisionResultSchema,
    yield* post(principal, 'save-revision', { contentId, document: { blocks: [], title }, variantId }),
  );
  yield* acceptedBody(
    PublishRevisionResultSchema,
    yield* post(principal, 'publish-revision', { contentId, expectedPublicationVersion: 0, revisionId, variantId }),
  );
  return { contentId, revisionId, title, variantId };
});

export type PublishedPage = Effect.Success<ReturnType<typeof publishedPage>>;

export interface StaffOperation {
  readonly access: 'read' | 'write';
  /** The status an admitted caller gets; every write but a create states a stale expectation, so nothing changes. */
  readonly admitted: number;
  readonly capability: string;
  /** A published read also admits the storefront client; nothing else admits a machine. */
  readonly machine?: true;
  readonly run: (principal: Principal) => Effect.Effect<ContentResponse>;
}

/** The three reads a consumer uses, each as asked for the Tenant context. */
export const publishedReads = [
  {
    body: { context: {}, language: 'cs', use: { useKey: 'about-us' } },
    capability: 'commerce.content.published.read',
    name: 'published-content',
  },
  { body: { context: {} }, capability: 'commerce.content.published-set.read', name: 'published-content-set' },
  { body: { after: 0, context: {} }, capability: 'commerce.content.published-changes.read', name: 'content-changes' },
] as const;

/** Every Content Action and read, each against one published page. */
export const staffOperations = (
  { post, read }: MountedContent,
  { contentId, revisionId, variantId }: PublishedPage,
): readonly StaffOperation[] => {
  const write = (capability: string, action: string, body: Parameters<typeof post>[2], admitted = 409) => ({
    access: 'write' as const,
    admitted,
    capability,
    run: (principal: Principal) => post(principal, action, body),
  });
  const query = (capability: string, name: string, body: Parameters<typeof read>[2]) => ({
    access: 'read' as const,
    admitted: 200,
    capability,
    run: (principal: Principal) => read(principal, name, body),
  });
  const stale = { expectedPublicationVersion: 99 };
  return [
    write('commerce.content.content.create', 'create-content', { internalName: 'Page', kind: 'PAGE' }, 200),
    write('commerce.content.content.rename', 'rename-content', {
      contentId,
      expectedVersion: 99,
      internalName: 'Renamed',
    }),
    write('commerce.content.variant.create', 'create-variant', {
      contentId,
      language: 'cs',
      scope: { kind: 'TENANT' },
    }),
    write('commerce.content.revision.save', 'save-revision', {
      contentId,
      document: { blocks: [], title: 'Over no head' },
      variantId,
    }),
    write('commerce.content.publication.publish', 'publish-revision', { ...stale, contentId, revisionId, variantId }),
    write('commerce.content.publication.withdraw', 'withdraw-publication', { ...stale, contentId, variantId }),
    write('commerce.content.selection.change', 'change-selection', {
      choice: 'NONE',
      expectedVersion: 99,
      language: 'cs',
      target: { kind: 'TENANT' },
      use: { useKey: 'about-us' },
    }),
    write('commerce.content.external-domain.change', 'change-external-domain', {
      allowed: true,
      expectedVersion: 99,
      host: 'matrix.example',
    }),
    {
      ...query('commerce.content.article-image.read', 'article-image', {
        assetId: contentId,
        rendition: 'full',
        revisionId,
        useKey: 'about-us',
        variantId,
      }),
      admitted: 404,
      machine: true,
    },
    query('commerce.content.content.list', 'content-management-list', {}),
    query('commerce.content.content.read', 'content-management-detail', { contentId }),
    query('commerce.content.revision.preview', 'content-revision-preview', { contentId, revisionId, variantId }),
    query('commerce.content.history.read', 'content-history', { contentId }),
    query('commerce.content.selection.read', 'content-selection-list', {}),
    query('commerce.content.external-domain.read', 'content-external-domains', {}),
    query('commerce.content.wording.read', 'published-wording', { contentId, variantId }),
    // The page places no media, so Core Media is not asked.
    query('commerce.content.media.read', 'content-media-current', { contentId, context: {}, variantId }),
    ...publishedReads.map(({ body, capability, name }) => ({
      ...query(capability, name, body),
      machine: true as const,
    })),
  ];
};
