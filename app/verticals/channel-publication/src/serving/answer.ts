import { Match, Schema } from 'effect';
import type { Data, Stream } from 'effect';

import { isInternalProblemCause, publicProblemOf } from '../eligibility/public-surface.ts';
import { ORIGIN_MARK_HEADER } from './origin-mark.ts';
import type { PublicDocumentStreamAborted } from './stream-aborted.ts';

/*
 * The HTTP and cache matrix of the anonymous document path (#1736, DEV-05). The service decides an outcome from the
 * database on every request; this module is the one place that turns an outcome into a status, the cache headers and a
 * body class. A public answer never carries a SQL text, a Tenant, a target, a revision a caller did not already receive,
 * a reason code or a diagnostic: the problem bodies are fixed text.
 */

/** Why a published document is temporarily not answered. Each one is a database fact, never a guess. */
export const NotIssuedReasonSchema = Schema.Literals(['EVIDENCE_EXPIRED', 'INVALIDATED', 'NOT_ACTIVE', 'NOT_ISSUED']);
export type NotIssuedReason = typeof NotIssuedReasonSchema.Type;

/** The bytes of one document, streamed; the stream fails, never ends short, when it cannot honestly continue. */
type DocumentBody = Stream.Stream<Uint8Array, typeof PublicDocumentStreamAborted.Type>;

const NO_CACHE = 'no-cache';
const NO_STORE = 'no-store';
const CACHE_CONTROL = 'cache-control';

const isNotIssuedReason = Schema.is(NotIssuedReasonSchema);

/**
 * What a serving decision that does not serve answers. Which of the two public answers a cause gets is decided once, by
 * `publicProblemOf` of the public surface: a withdrawn address is known and gone, which a caller sees as not found; a
 * revision that is merely not answerable now is a temporary refusal. A reason this code does not know is a temporary
 * refusal as well, never a retirement. The public path and the proof of a withdrawal both read it here.
 */
export const refusalOutcomeOf = (reason: string): PublicOutcome => {
  if (!isInternalProblemCause(reason)) {
    return { _tag: 'Unavailable' };
  }
  if (publicProblemOf(reason) === 'NotFound') {
    return { _tag: 'NotFound' };
  }
  return isNotIssuedReason(reason) ? { _tag: 'NotIssued', reason } : { _tag: 'Unavailable' };
};

/** The one outcome that carries bytes. */
type DocumentOutcome = Data.TaggedEnum<{
  Document: {
    readonly body: DocumentBody;
    readonly byteLength: number;
    readonly contentType: string;
    readonly entityTag: string;
  };
}>;

/** Every outcome that has no bytes to carry. */
const BodylessOutcomeSchema = Schema.Union([
  Schema.TaggedStruct('MethodNotAllowed', {}),
  // The mark of the database that did not find the address; absent when no database was asked.
  Schema.TaggedStruct('NotFound', { originMark: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct('NotIssued', { reason: NotIssuedReasonSchema }),
  Schema.TaggedStruct('NotModified', { entityTag: Schema.String }),
  Schema.TaggedStruct('Unavailable', {}),
]);

/** What a request resolves to. The document is the only outcome that carries bytes. */
export type PublicOutcome = DocumentOutcome | typeof BodylessOutcomeSchema.Type;

const ProblemKindSchema = Schema.Literals(['MethodNotAllowed', 'NotFound', 'TemporarilyNotIssued']);
type ProblemKind = typeof ProblemKindSchema.Type;

/** The answer that carries a document: 200, revalidated by its strong entity tag on every use. */
type BodyAnswer = Data.TaggedEnum<{
  Body: {
    readonly body: DocumentBody;
    readonly headers: {
      readonly [CACHE_CONTROL]: typeof NO_CACHE;
      readonly 'content-length': string;
      readonly 'content-type': string;
      readonly etag: string;
    };
    readonly status: 200;
  };
}>;

/** The answers that carry no document: 304 after admissibility, and every refusal, which is never stored. */
const BodylessAnswerSchema = Schema.Union([
  Schema.TaggedStruct('Empty', {
    headers: Schema.Struct({ [CACHE_CONTROL]: Schema.Literal(NO_CACHE), etag: Schema.String }),
    status: Schema.Literal(304),
  }),
  Schema.TaggedStruct('Problem', {
    headers: Schema.Struct({
      allow: Schema.optionalKey(Schema.Literal('GET')),
      [CACHE_CONTROL]: Schema.Literal(NO_STORE),
      [ORIGIN_MARK_HEADER]: Schema.optionalKey(Schema.String),
    }),
    kind: ProblemKindSchema,
    retryable: Schema.Boolean,
    status: Schema.Literals([404, 405, 503]),
  }),
]);

/** A document answers revalidation by the entity tag after admissibility; everything else is never stored. */
export type PublicAnswer = BodyAnswer | typeof BodylessAnswerSchema.Type;

const problem = (
  kind: ProblemKind,
  status: 404 | 405 | 503,
  retryable: boolean,
  headers: { readonly allow?: 'GET'; readonly [ORIGIN_MARK_HEADER]?: string } = {},
): PublicAnswer => ({
  _tag: 'Problem',
  headers: { ...headers, [CACHE_CONTROL]: NO_STORE },
  kind,
  retryable,
  status,
});

/** The fixed public text of each problem. It names nothing a caller sent or the database holds. */
export const PROBLEM_TEXT = {
  MethodNotAllowed: { detail: 'Only GET is supported.', title: 'Method not allowed' },
  NotFound: { detail: 'No document is published at this address.', title: 'Document not found' },
  TemporarilyNotIssued: {
    detail: 'The document cannot be issued right now.',
    title: 'Document temporarily not issued',
  },
} as const satisfies Record<ProblemKind, { readonly detail: string; readonly title: string }>;

/**
 * The matrix. 200 and 304 are the only answers that may be cached, and only as `no-cache`: a stored copy is
 * revalidated on every use and the revalidation is evaluated after admissibility, so an invalidated or withdrawn
 * document never answers 304. An unknown, malformed or withdrawn address is 404 and says nothing else. A document that
 * exists but cannot be issued now, and an outage of the database, are 503: a retryable fact, never a retirement.
 */
export const answerFor = (outcome: PublicOutcome): PublicAnswer =>
  Match.value(outcome).pipe(
    Match.withReturnType<PublicAnswer>(),
    Match.tagsExhaustive({
      Document: ({ body, byteLength, contentType, entityTag }) => ({
        _tag: 'Body',
        body,
        headers: {
          [CACHE_CONTROL]: NO_CACHE,
          'content-length': String(byteLength),
          'content-type': contentType,
          etag: entityTag,
        },
        status: 200,
      }),
      MethodNotAllowed: () => problem('MethodNotAllowed', 405, false, { allow: 'GET' }),
      NotFound: ({ originMark }) =>
        problem('NotFound', 404, false, originMark === undefined ? {} : { [ORIGIN_MARK_HEADER]: originMark }),
      NotIssued: () => problem('TemporarilyNotIssued', 503, true),
      NotModified: ({ entityTag }) => ({
        _tag: 'Empty',
        headers: { [CACHE_CONTROL]: NO_CACHE, etag: entityTag },
        status: 304,
      }),
      Unavailable: () => problem('TemporarilyNotIssued', 503, true),
    }),
  );

/** If-None-Match compares weakly and may list several tags or `*` (RFC 9110 section 13.1.2). */
export const matchesEntityTag = (header: string, entityTag: string): boolean =>
  header
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//u, ''))
    .some((candidate) => candidate === '*' || candidate === entityTag);
