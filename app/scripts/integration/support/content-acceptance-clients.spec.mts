/*
 * Every client function Content publishes that takes an explicit authorization, run against the built server: the
 * Action clients of `@app/content/api/client` and the read clients of `@app/content-contracts/<read>/client`.
 */
import { randomUUID } from 'node:crypto';

import { Effect, Schema } from 'effect';
import { expect } from 'effect-rstest';

import { executeContentChangesWithAuthorization } from '../../../packages/content-contracts/src/api/content-changes-client.ts';
import { executeContentExternalDomainsWithAuthorization } from '../../../packages/content-contracts/src/api/content-external-domains-client.ts';
import { executeContentHistoryWithAuthorization } from '../../../packages/content-contracts/src/api/content-history-client.ts';
import { executeContentManagementDetailWithAuthorization } from '../../../packages/content-contracts/src/api/content-management-detail-client.ts';
import { executeContentManagementListWithAuthorization } from '../../../packages/content-contracts/src/api/content-management-list-client.ts';
import { executeContentMediaCurrentWithAuthorization } from '../../../packages/content-contracts/src/api/content-media-current-client.ts';
import { executeContentRevisionPreviewWithAuthorization } from '../../../packages/content-contracts/src/api/content-revision-preview-client.ts';
import { executeContentSelectionListWithAuthorization } from '../../../packages/content-contracts/src/api/content-selection-list-client.ts';
import { executePublishedContentWithAuthorization } from '../../../packages/content-contracts/src/api/published-content-client.ts';
import { executePublishedContentSetWithAuthorization } from '../../../packages/content-contracts/src/api/published-content-set-client.ts';
import { executePublishedWordingWithAuthorization } from '../../../packages/content-contracts/src/api/published-wording-client.ts';
import {
  executeChangeExternalDomainWithAuthorization,
  executeChangeSelectionWithAuthorization,
  executeCreateContentWithAuthorization,
  executeCreateVariantWithAuthorization,
  executePublishRevisionWithAuthorization,
  executeRenameContentWithAuthorization,
  executeSaveRevisionWithAuthorization,
  executeWithdrawPublicationWithAuthorization,
} from '../../../verticals/content/shared/content-client.ts';
import { ContentDocumentSchema } from '../../../packages/content-contracts/src/document/document.ts';
import { ExternalHostSchema } from '../../../packages/content-contracts/src/domain/external-url.ts';
import {
  ChangeExternalDomainResultSchema,
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  RenameContentResultSchema,
  SaveRevisionResultSchema,
  WithdrawPublicationResultSchema,
} from '../../../verticals/content/shared/action-contracts.ts';

import { textPage } from './content-acceptance-journeys.spec.mts';
import { ContentAcceptanceWorld } from './content-acceptance-world.spec.mts';
import type { Actor } from './content-acceptance-world.spec.mts';

/** One editorial and consumer round trip in which each published client is the only carrier. */
export const publishedClientRoundTrip = Effect.gen(function* publishedClientRoundTrip() {
  const { clientAccess } = yield* ContentAcceptanceWorld;
  const useKey = 'clients-use';
  const host = yield* Schema.decodeUnknownEffect(ExternalHostSchema)('clients.example');
  const document = yield* Schema.decodeUnknownEffect(ContentDocumentSchema)(textPage('Klient', 'Text přes klienta.'));
  const language = 'cs';
  const target = { kind: 'TENANT' } as const;
  const use = { useKey };
  /** A fresh assertion for each call, as each is single-use. */
  const read = <Success, Failure, Services>(
    actor: Actor,
    client: (
      authorization: string,
      requestCorrelation: string,
      options: { readonly baseUrl: string; readonly compositionRevision: string },
    ) => Effect.Effect<Success, Failure, Services>,
  ) =>
    clientAccess(actor).pipe(
      Effect.flatMap(({ authorization, ...options }) =>
        client(authorization, `d23-acceptance-${randomUUID()}`, options),
      ),
    );
  /** An Action's answer as its ordinary run's result: a parked proposal would not decode. */
  const act = <Result extends Schema.ConstraintDecoder<unknown>, Success, Failure, Services>(
    result: Result,
    client: (
      authorization: string,
      requestCorrelation: string,
      options: { readonly baseUrl: string; readonly compositionRevision: string; readonly idempotencyKey: string },
    ) => Effect.Effect<Success, Failure, Services>,
  ) =>
    read('editor', (authorization, requestCorrelation, options) =>
      client(authorization, requestCorrelation, { ...options, idempotencyKey: randomUUID() }),
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(result)));

  const created = yield* act(CreateContentResultSchema, (...invocation) =>
    executeCreateContentWithAuthorization({ internalName: 'Klient', kind: 'PAGE' }, ...invocation),
  );
  const { contentId } = created;
  const internalName = 'Klient po přejmenování';
  const renamed = yield* act(RenameContentResultSchema, (...invocation) =>
    executeRenameContentWithAuthorization({ contentId, expectedVersion: created.version, internalName }, ...invocation),
  );
  expect(renamed.version).toBe(created.version + 1);
  const { variantId } = yield* act(CreateVariantResultSchema, (...invocation) =>
    executeCreateVariantWithAuthorization({ contentId, language, scope: target }, ...invocation),
  );
  const { revisionId } = yield* act(SaveRevisionResultSchema, (...invocation) =>
    executeSaveRevisionWithAuthorization({ contentId, document, variantId }, ...invocation),
  );
  const publication = { contentId, variantId };
  yield* act(PublishRevisionResultSchema, (...invocation) =>
    executePublishRevisionWithAuthorization(
      { ...publication, expectedPublicationVersion: 0, revisionId },
      ...invocation,
    ),
  );
  yield* act(ChangeSelectionResultSchema, (...invocation) =>
    executeChangeSelectionWithAuthorization(
      { choice: 'VARIANT', expectedVersion: 0, language, target, use, variantId },
      ...invocation,
    ),
  );
  yield* act(ChangeExternalDomainResultSchema, (...invocation) =>
    executeChangeExternalDomainWithAuthorization({ allowed: true, expectedVersion: 0, host }, ...invocation),
  );

  const shown = yield* read('storefront', (...invocation) =>
    executePublishedContentWithAuthorization({ context: {}, language, use }, ...invocation),
  );
  expect(shown).toMatchObject({ outcome: 'PUBLISHED', revisionRef: { resourceId: revisionId } });
  const set = yield* read('storefront', (...invocation) =>
    executePublishedContentSetWithAuthorization({ context: {} }, ...invocation),
  );
  expect(set.entries).toContainEqual(expect.objectContaining({ outcome: 'PUBLISHED', revisionId, use }));
  const changes = yield* read('storefront', (...invocation) =>
    executeContentChangesWithAuthorization({ after: 0, context: {} }, ...invocation),
  );
  expect(changes.changes).toContainEqual(expect.objectContaining({ kind: 'PUBLICATION_CHANGED', revisionId }));

  const wording = yield* read('editor', (...invocation) =>
    executePublishedWordingWithAuthorization(publication, ...invocation),
  );
  expect(wording).toMatchObject({ revisionId });
  const listed = yield* read('editor', (...invocation) =>
    executeContentManagementListWithAuthorization({}, ...invocation),
  );
  expect(listed.contents).toContainEqual(expect.objectContaining({ contentId, internalName }));
  const detail = yield* read('editor', (...invocation) =>
    executeContentManagementDetailWithAuthorization({ contentId }, ...invocation),
  );
  expect(detail).toMatchObject({
    internalName,
    selections: [{ use, variantId }],
    variants: [{ publication: { publishedRevisionId: revisionId }, variantId }],
  });
  const history = yield* read('editor', (...invocation) =>
    executeContentHistoryWithAuthorization({ contentId }, ...invocation),
  );
  expect(history.events).toContainEqual(expect.objectContaining({ kind: 'PUBLISHED', revisionId }));
  const preview = yield* read('editor', (...invocation) =>
    executeContentRevisionPreviewWithAuthorization({ contentId, revisionId, variantId }, ...invocation),
  );
  expect(preview).toMatchObject({ revision: { revisionId }, status: 'PREVIEW' });
  const media = yield* read('editor', (...invocation) =>
    executeContentMediaCurrentWithAuthorization({ contentId, context: {}, variantId }, ...invocation),
  );
  // This page places nothing.
  expect(media).toMatchObject({ placements: [], revisionId });
  const selections = yield* read('editor', (...invocation) =>
    executeContentSelectionListWithAuthorization({ useKey }, ...invocation),
  );
  expect(selections.selections).toMatchObject([{ use, variantId }]);
  const domains = yield* read('editor', (...invocation) =>
    executeContentExternalDomainsWithAuthorization({}, ...invocation),
  );
  expect(domains.domains.map((domain) => domain.host)).toContain(host);

  const withdrawn = yield* act(WithdrawPublicationResultSchema, (...invocation) =>
    executeWithdrawPublicationWithAuthorization({ ...publication, expectedPublicationVersion: 1 }, ...invocation),
  );
  expect(withdrawn).toMatchObject({ publicationVersion: 2, revisionId });
  return { contentId, revisionId, variantId };
});
