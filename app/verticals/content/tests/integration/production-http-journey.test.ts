import { ContentHistoryResponseSchema } from '@app/content-contracts/content-history';
import { ContentManagementDetailResponseSchema } from '@app/content-contracts/content-management-detail';
import { ContentManagementListResponseSchema } from '@app/content-contracts/content-management-list';
import { ContentSelectionListResponseSchema } from '@app/content-contracts/content-selection-list';
import type { ContentKind } from '@app/content-contracts/content';
import { ContentIdSchema } from '@app/content-contracts/identity';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  fullDocument,
  productRef,
  tenantId as fixtureTenantId,
  uuid,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import {
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
  WithdrawPublicationResultSchema,
} from '../../shared/action-contracts.ts';
import { contentManifest } from '../../vertical.manifest.ts';
import { acceptedBody, mountContent, nativeServices } from '../support/production-http.fixture.ts';
import { CONTENT_CAPABILITIES, grantContentCapabilities } from '../support/roles.fixture.ts';

/*
 * The whole editorial lifecycle with nothing but the public HTTP Actions and reads and a Shell-shaped signed
 * assertion: no Content page, screen or private write path exists. Every block family round-trips.
 */

const documentOf = (documentJson: string) => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(documentJson);

type Block = ReturnType<typeof fullDocument>['blocks'][number];

const WirePreviewSchema = Schema.Struct({
  publication: Schema.Record(Schema.String, Schema.Json),
  revision: Schema.Struct({ document: Schema.Json, editorialNote: Schema.String, revisionId: ContentIdSchema }),
  status: Schema.String,
});

const SHARED = ['bulletList', 'heading', 'mediaPlacement', 'paragraph'];
/** Which families each tested kind holds, so together they hold all of them. */
const FAMILIES: readonly (readonly [ContentKind, readonly string[]])[] = [
  ['PAGE', [...SHARED, 'blockReference', 'comparisonTable', 'procedure', 'questionAnswer', 'testResult']],
  ['LEGAL_PAGE', SHARED],
  ['MARKETING_COPY', [...SHARED, 'comparisonTable', 'marketing', 'questionAnswer', 'testResult']],
  ['BANNER', [...SHARED, 'banner']],
  ['COLLECTION', [...SHARED, 'collectionItem']],
];

/** The shared contract fixture, cut to what a kind may hold and pointed at this Tenant's own records. */
const documentFor = (
  [kind, families]: (typeof FAMILIES)[number],
  own: { readonly blockVariantId: string; readonly linkedContentId: string; readonly tenantId: string },
) => {
  const { attribution, blocks, legal, seo, title, titleSubjects } = fullDocument();
  const held = blocks.filter((block: Block) => families.includes(block.type));
  const document = {
    attribution,
    blocks: held.map((block) =>
      block.type === 'mediaPlacement' ? { ...block, dataBlockId: held[0]?.blockId } : block,
    ),
    seo,
    title: `${title} ${kind}`,
    titleSubjects,
  };
  return documentOf(
    JSON.stringify(kind === 'LEGAL_PAGE' ? { ...document, legal } : document)
      .replaceAll(fixtureTenantId, own.tenantId)
      .replaceAll(uuid(26), own.blockVariantId)
      .replaceAll(uuid(10), own.linkedContentId)
      .replaceAll(uuid(20), own.linkedContentId),
  );
};

it.layer(nativeServices, { excludeTestServices: true })(
  'Content editorial journey over the public HTTP surface',
  (suite) => {
    suite.effect(
      '1459-S01/S11 creates, edits, previews, selects, publishes and withdraws through Content Actions alone',
      () =>
        Effect.gen(function* journey() {
          const content = yield* mountContent(makeContentApiRuntime);
          const { fixture, post, read } = content;
          const { manager, tenantId } = fixture;
          yield* grantContentCapabilities(fixture, [
            { capabilityKeys: CONTENT_CAPABILITIES, principalId: manager.principalId },
          ]);
          const create = Effect.fn('ContentTest.create')(function* create(kind: ContentKind, name: string) {
            const body =
              kind === 'MARKETING_COPY'
                ? { internalName: name, kind, subject: { ...productRef(), tenantId } }
                : { internalName: name, kind };
            const { contentId } = yield* acceptedBody(
              CreateContentResultSchema,
              yield* post(manager, 'create-content', body),
            );
            const { variantId } = yield* acceptedBody(
              CreateVariantResultSchema,
              yield* post(manager, 'create-variant', { contentId, language: 'cs', scope: { kind: 'TENANT' } }),
            );
            return { contentId, variantId };
          });
          const shared = yield* create('NAMED_BLOCK', 'Shared delivery note');
          const linked = yield* create('PAGE', 'Terms');
          const own = { blockVariantId: shared.variantId, linkedContentId: linked.contentId, tenantId };

          for (const families of FAMILIES) {
            const [kind] = families;
            const { contentId, variantId } = yield* create(kind, `${kind} journey`);
            const named = { contentId, variantId };
            const document = documentFor(families, own);

            const first = yield* acceptedBody(
              SaveRevisionResultSchema,
              yield* post(manager, 'save-revision', {
                ...named,
                document: { blocks: [], title: 'First draft' },
              }),
            );
            const { revisionId } = yield* acceptedBody(
              SaveRevisionResultSchema,
              yield* post(manager, 'save-revision', {
                ...named,
                document,
                editorialNote: 'Check before release',
                expectedHeadRevisionId: first.revisionId,
              }),
            );
            /** The preview exactly as the wire carries it, so an added or lost document member shows. */
            const preview = Effect.gen(function* currentPreview() {
              const response = yield* read(manager, 'content-revision-preview', { ...named, revisionId });
              expect(response.status, response.text).toBe(200);
              return yield* Schema.decodeUnknownEffect(WirePreviewSchema)(response.body);
            });
            const drafted = yield* preview;
            expect(drafted).toMatchObject({ publication: { state: 'NEVER_PUBLISHED', version: 0 }, status: 'PREVIEW' });
            expect(drafted.revision).toMatchObject({ editorialNote: 'Check before release', revisionId });
            expect(drafted.revision.document).toEqual(document);

            const use =
              kind === 'MARKETING_COPY'
                ? { subject: { ...productRef(), tenantId }, useKey: 'product-marketing' }
                : { useKey: kind.toLowerCase().replaceAll('_', '-') };
            yield* acceptedBody(
              ChangeSelectionResultSchema,
              yield* post(manager, 'change-selection', {
                choice: 'VARIANT',
                expectedVersion: 0,
                language: 'cs',
                target: { kind: 'TENANT' },
                use,
                variantId,
              }),
            );
            const published = yield* acceptedBody(
              PublishRevisionResultSchema,
              yield* post(manager, 'publish-revision', { ...named, expectedPublicationVersion: 0, revisionId }),
            );
            expect(published).toMatchObject({ publicationVersion: 1, revisionId });
            const released = yield* preview;
            expect(released.publication).toMatchObject({ publishedRevisionId: revisionId, state: 'PUBLISHED' });
            expect(released.revision.document).toEqual(document);

            yield* acceptedBody(
              WithdrawPublicationResultSchema,
              yield* post(manager, 'withdraw-publication', { ...named, expectedPublicationVersion: 1 }),
            );
            const withdrawn = yield* preview;
            expect(withdrawn.publication).toMatchObject({ state: 'WITHDRAWN', version: 2 });
            expect(withdrawn.revision.document).toEqual(document);

            const detail = yield* acceptedBody(
              ContentManagementDetailResponseSchema,
              yield* read(manager, 'content-management-detail', { contentId }),
            );
            expect(detail.variants).toMatchObject([
              { headRevisionId: revisionId, publication: { state: 'WITHDRAWN', version: 2 }, variantId },
            ]);
            // Withdrawal removes no selection: the use still names the variant.
            expect(detail.selections).toMatchObject([{ use, variantId, version: 1 }]);
            const history = yield* acceptedBody(
              ContentHistoryResponseSchema,
              yield* read(manager, 'content-history', { contentId }),
            );
            expect(history.events.map((event) => (event.type === 'SELECTION' ? event.type : event.kind))).toEqual([
              'SELECTION',
              'PUBLISHED',
              'WITHDRAWN',
            ]);
          }

          const listed = yield* acceptedBody(
            ContentManagementListResponseSchema,
            yield* read(manager, 'content-management-list', {}),
          );
          expect(listed.contents).toHaveLength(FAMILIES.length + 2);
          const selections = yield* acceptedBody(
            ContentSelectionListResponseSchema,
            yield* read(manager, 'content-selection-list', {}),
          );
          expect(selections.selections).toHaveLength(FAMILIES.length);

          // The staff editor handles articles and pages, and every page, navigation entry and
          // component it contributes is a read: each change still goes through the Actions above.
          const { navigation, pages, publicComponents } = contentManifest.publicSurface.shellContributions;
          expect(navigation.map(({ pageKey }) => pageKey)).toEqual([
            'commerce.content.page.articles',
            'commerce.content.page.system',
          ]);
          expect(pages.map(({ entrypoint }) => entrypoint.entrypointKey).toSorted()).toEqual([
            'commerce.content.page.article-editor',
            'commerce.content.page.article-new',
            'commerce.content.page.articles',
            'commerce.content.page.system',
            'commerce.content.page.system-editor',
            'commerce.content.page.system-new',
          ]);
          expect(publicComponents).toEqual([]);
          expect(pages.map(({ entrypoint }) => entrypoint.access)).toEqual(pages.map(() => 'read'));
        }),
      300_000,
    );
  },
);
