import {
  ArticleImageRequestSchema,
  ArticleImageResponseSchema,
  isArticlePreview,
} from '@app/content-contracts/article-image';
import type { ArticleImageRequest } from '@app/content-contracts/article-image';
import { defineRead, defineTenantModuleEntrypoint } from '@app/core-runtime';
import type { ReadHandlerContext } from '@app/core-runtime';
import { Effect, Option } from 'effect';
import {
  STOREFRONT_CLIENT_WORKLOAD,
  publishedContentQueryServiceForScope,
} from '../services/published-content-query.service.ts';
import type { PublishedContentQueries } from '../services/published-content-query.service.ts';
import { answeredAtOnePosition } from './one-moment.ts';
import { answerableOrUnavailable, contentRecordNotFound } from './read-failures.ts';

const owner = 'commerce.content';
const key = 'commerce.content.api.article-image';
const handle = Effect.fn('ArticleImage.read')(function* read(
  input: ArticleImageRequest,
  { services }: ReadHandlerContext<PublishedContentQueries>,
) {
  if (isArticlePreview(input) && (yield* answerableOrUnavailable(services.storefrontClient))) {
    return yield* contentRecordNotFound();
  }
  const found = yield* answeredAtOnePosition(
    answerableOrUnavailable(services.position()),
    answerableOrUnavailable(services.articleImage(input)),
  );
  if (Option.isNone(found)) {
    return yield* contentRecordNotFound();
  }
  const { contentBase64, contentSha256, mediaAssetId, mimeType } = found.value;
  return {
    evidence: {
      resultCount: 1,
      resultFingerprintHash: contentSha256,
      resultFingerprintSchema: 'core.media.rendition-sha256.v1',
      targetResource: { resourceId: mediaAssetId, resourceType: 'media_asset' },
    },
    result: { contentBase64, mimeType },
  };
});
export const articleImageRead = defineRead(
  {
    accessActor: {
      callers: ['commerce-storefront-api'],
      reason:
        'The Storefront API relays tenant article renditions to its registered storefront client. Only staff may preview staged images.',
      subject: 'identity',
      subjectWorkloads: [STOREFRONT_CLIENT_WORKLOAD],
    },
    accessDeclaration: {
      key: 'commerce.content.article-image.read',
      kind: 'read',
      modes: ['run'],
      placement: { group: 'revision', level: 'extended' },
      risk: 'sensitive',
      selectors: ['all'],
    },
    accessKind: 'detail',
    accessTarget: (input) => ({ moduleKey: owner, recordKey: input.variantId }),
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey: key,
      moduleKey: owner,
      role: 'api',
    }),
    evidencePolicy: { captureMode: 'hash_only', policyKey: 'commerce.content.api.article-image.evidence.v1' },
    inputSchema: ArticleImageRequestSchema,
    legalEntityScope: 'forbidden',
    owningModuleKey: owner,
    policies: [],
    readKey: key,
    resultSchema: ArticleImageResponseSchema,
    schemaVersion: '1',
  },
  handle,
  publishedContentQueryServiceForScope,
);
