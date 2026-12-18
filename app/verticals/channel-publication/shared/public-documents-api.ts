import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { HttpApiSchema } from 'effect/http-api';

/*
 * The anonymous public documents (#1736): the one hand-written HTTP surface of this owner that needs no credential. It
 * is declared to `api:check:ontos` as a public document boundary, which admits it only under
 * `/channel-publication/public/`, with GET as the only method that reads, with `If-None-Match` as the only request
 * header read, and served by `api/public-documents-server.ts` alone. A route added here is public: it may answer with
 * nothing a published revision does not carry.
 */

const XML_CONTENT_TYPE = 'application/xml; charset=utf-8';
const documentHeaders = {
  'cache-control': Schema.Literal('no-cache'),
  'content-length': Schema.String,
  etag: Schema.String,
};
const revalidatedHeaders = { 'cache-control': Schema.Literal('no-cache'), etag: Schema.String };
const refused = { 'cache-control': Schema.Literal('no-store') };
// A not found read from the database also names it, hashed with the asked key: what the withdrawal proof compares.
const notFoundHeaders = { ...refused, 'ontos-publication-origin': Schema.optionalKey(Schema.String) };
const refusedMethodHeaders = { allow: Schema.Literal('GET'), 'cache-control': Schema.Literal('no-store') };

export const PublicDocumentNotFoundProblemSchema = makeProblemDetailsSchema('PublicDocumentNotFoundProblem', 404);
export const PublicDocumentMethodNotAllowedProblemSchema = makeProblemDetailsSchema(
  'PublicDocumentMethodNotAllowedProblem',
  405,
);
export const PublicDocumentUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'PublicDocumentUnavailableProblem',
  503,
);

const getOptions = {
  error: [
    HttpApiSchema.WithHeaders(PublicDocumentNotFoundProblemSchema, notFoundHeaders),
    HttpApiSchema.WithHeaders(PublicDocumentUnavailableProblemSchema, refused),
  ],
  // An anonymous fetcher sends whatever headers it likes; only If-None-Match is read, the rest is ignored unread.
  headers: { 'if-none-match': Schema.optionalKey(Schema.String) },
  success: [
    HttpApiSchema.WithHeaders(HttpApiSchema.StreamUint8Array({ contentType: XML_CONTENT_TYPE }), documentHeaders),
    HttpApiSchema.WithHeaders(HttpApiSchema.Empty(304), revalidatedHeaders),
  ],
} as const;

const refusedMethod = {
  error: HttpApiSchema.WithHeaders(PublicDocumentMethodNotAllowedProblemSchema, refusedMethodHeaders),
} as const;
const keyParams = { publicKey: Schema.String } as const;
const partParams = { partName: Schema.String, publicKey: Schema.String } as const;
const documentPath = '/channel-publication/public/:publicKey';
const partPath = '/channel-publication/public/:publicKey/parts/:partName';

/** The group takes the identifier of the owner's API, so one handler layer serves it wherever the group is added. */
export const PublicDocumentsApi = HttpApi.make('ChannelPublicationApi').add(
  HttpApiGroup.make('publicDocument')
    .add(HttpApiEndpoint.get('document', documentPath, { ...getOptions, params: keyParams }))
    .add(HttpApiEndpoint.get('part', partPath, { ...getOptions, params: partParams }))
    // Every other method is declared only to be refused with one fixed answer; none of them reads anything.
    .add(HttpApiEndpoint.head('headDocument', documentPath, { ...refusedMethod, params: keyParams }))
    .add(HttpApiEndpoint.post('postDocument', documentPath, { ...refusedMethod, params: keyParams }))
    .add(HttpApiEndpoint.put('putDocument', documentPath, { ...refusedMethod, params: keyParams }))
    .add(HttpApiEndpoint.patch('patchDocument', documentPath, { ...refusedMethod, params: keyParams }))
    .add(HttpApiEndpoint.delete('deleteDocument', documentPath, { ...refusedMethod, params: keyParams }))
    .add(HttpApiEndpoint.options('optionsDocument', documentPath, { ...refusedMethod, params: keyParams }))
    .add(HttpApiEndpoint.head('headPart', partPath, { ...refusedMethod, params: partParams }))
    .add(HttpApiEndpoint.post('postPart', partPath, { ...refusedMethod, params: partParams }))
    .add(HttpApiEndpoint.put('putPart', partPath, { ...refusedMethod, params: partParams }))
    .add(HttpApiEndpoint.patch('patchPart', partPath, { ...refusedMethod, params: partParams }))
    .add(HttpApiEndpoint.delete('deletePart', partPath, { ...refusedMethod, params: partParams }))
    .add(HttpApiEndpoint.options('optionsPart', partPath, { ...refusedMethod, params: partParams }))
    .annotate(HttpApi.HeadersParseOptions, { onExcessProperty: 'ignore' }),
);
