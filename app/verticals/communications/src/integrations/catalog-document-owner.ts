import { executeCatalogDocumentDisclosureWithAuthorization } from '@app/catalog-customer-product-contracts/catalog-document-disclosure/client';
import {
  CATALOG_DOCUMENT_RESOURCE_TYPE,
  CatalogDocumentDisclosureRequestSchema,
  CatalogDocumentDisclosureResponseSchema,
} from '@app/catalog-customer-product-contracts/catalog-document-disclosure';
import type { CatalogDocumentDisclosureRequest } from '@app/catalog-customer-product-contracts/catalog-document-disclosure';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import type { Duration } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { CommunicationResourceRefSchema } from '../domain/catalog/vocabulary.ts';
import { DocumentOwnerUnavailable } from '../domain/documents/document-owner-errors.ts';
import { DocumentLinkOwner, DocumentResolution } from '../domain/documents/document-owner.ts';
import type { DocumentResolveQuery } from '../domain/documents/document-owner.ts';
import { containDefect } from '../domain/handoff/defect-containment.ts';
import { safeCauseOf } from '../domain/intake/safe-cause.ts';
import { CurrentOwnerCall } from './owner-call.ts';
import type { OwnerCall } from './owner-call.ts';

/**
 * The live document owner of Catalog documents (#1791). Catalog alone decides about its document and prepares the link;
 * Communications asks it for every resolution, under the authority of the handoff in progress, and keeps no answer. Any
 * document of another module has no owner adapter, so it stays unavailable.
 */

const CATALOG_AUDIENCE = 'catalog';
const CATALOG_DECLARATION_KEY = 'commerce.catalog.catalog-document-disclosure.read';

/** How ONE question reaches Catalog; the only part a composition replaces. */
export type CatalogDocumentOwnerTransport = (
  request: CatalogDocumentDisclosureRequest,
  call: OwnerCall,
) => Effect.Effect<unknown, Error | { readonly status: number }>;

export const catalogDocumentOwnerTransportLive =
  (crypto: SecureRandom.SecureRandom['Service']): CatalogDocumentOwnerTransport =>
  (request, call) =>
    acquireDelegatedGatewayContext(
      {
        audience: CATALOG_AUDIENCE,
        legalEntityScope: 'subject',
        requestCorrelation: call.correlation(),
        subject: call.subjectFor({
          ask: 'DOCUMENT_DISCLOSURE',
          declarationKey: CATALOG_DECLARATION_KEY,
          decodedRequest: request,
        }),
      },
      crypto,
    ).pipe(
      Effect.flatMap(({ apiBaseUrl, authorization, compositionRevision }) =>
        executeCatalogDocumentDisclosureWithAuthorization(request, authorization, call.correlation(), {
          baseUrl: new URL(apiBaseUrl),
          compositionRevision,
        }),
      ),
    );

const decodeRequest = Schema.decodeUnknownOption(CatalogDocumentDisclosureRequestSchema, { onExcessProperty: 'error' });
const decodeResponse = Schema.decodeUnknownOption(CatalogDocumentDisclosureResponseSchema, {
  onExcessProperty: 'error',
});

const decodeRef = Schema.decodeUnknownOption(CommunicationResourceRefSchema);

const unavailable = (cause?: unknown) => {
  const failure = new DocumentOwnerUnavailable({ reason: 'OWNER_UNAVAILABLE' });
  return cause === undefined
    ? failure
    : Object.defineProperty(failure, 'cause', { enumerable: false, value: safeCauseOf(cause) });
};

const questionOf = (query: DocumentResolveQuery) =>
  query.document.resourceType === CATALOG_DOCUMENT_RESOURCE_TYPE && query.form === 'LINK'
    ? decodeRequest({
        attemptId: query.attemptId,
        documentRef: { ...query.document, tenantId: query.tenantId },
        recipientRef: { ...query.recipient.recipientRef, tenantId: query.tenantId },
      })
    : Option.none();

type CatalogApproval = Extract<typeof CatalogDocumentDisclosureResponseSchema.Type, { readonly status: 'APPROVED' }>;

/** Catalog's approval in Communications' own references; one it cannot name is no answer. */
const approvalOf = ({ assetRef, attemptId, link, recipientRef, revision }: CatalogApproval) =>
  Option.match(Option.all({ asset: decodeRef(assetRef), recipient: decodeRef(recipientRef) }), {
    onNone: () => Effect.fail(unavailable()),
    onSome: ({ asset, recipient }) =>
      Effect.succeed(
        DocumentResolution.Approved({
          asset: { ref: asset, revision },
          attemptId,
          link: Redacted.make(link),
          recipientRef: recipient,
        }),
      ),
  });

export const catalogDocumentOwnerLayer = (
  settings: { readonly checkTimeout: Duration.Input },
  transport: CatalogDocumentOwnerTransport,
) =>
  Layer.succeed(DocumentLinkOwner, {
    resolve: (query) =>
      Effect.gen(function* resolveCatalogDocument() {
        if (query.document.moduleId !== 'commerce.catalog') {
          return yield* unavailable();
        }
        const question = questionOf(query);
        // A document this owner never approves in this shape (an attachment, another resource type) is refused unasked.
        if (Option.isNone(question)) {
          return DocumentResolution.DisclosureForbidden();
        }
        const call = yield* CurrentOwnerCall;
        if (Option.isNone(call) || !call.value.mayAsk('DOCUMENT_DISCLOSURE')) {
          return yield* unavailable();
        }
        const answer = yield* transport(question.value, call.value).pipe(
          Effect.mapError((cause) => unavailable(cause)),
        );
        const decoded = decodeResponse(answer);
        if (Option.isNone(decoded)) {
          return yield* unavailable();
        }
        return yield* Match.value(decoded.value).pipe(
          Match.discriminatorsExhaustive('status')({
            APPROVED: approvalOf,
            FORBIDDEN: () => Effect.succeed(DocumentResolution.DisclosureForbidden()),
            MEDIA_UNAVAILABLE: () => Effect.succeed(DocumentResolution.MediaUnavailable()),
          }),
        );
      }).pipe(
        Effect.timeoutOrElse({ duration: settings.checkTimeout, orElse: () => Effect.fail(unavailable()) }),
        containDefect('DOCUMENT_OWNER_DEFECT', unavailable),
      ),
  });
