/**
 * The search wire between the browser and this storefront's own BFF. The browser asks one question and the BFF answers
 * it with the identity it echoed and either the contract answer untouched or one refusal; an answer is shown only when
 * both its request and its identity are the current ones (#1599 #1647 #1685).
 */
import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchFiltersSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSortSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '@app/storefront-foundation/render/view';
import { Result, Schema } from 'effect';

export const CATEGORY_PATH = '/category';
export const SEARCH_PATH = '/search';
export const SEARCH_MEDIA_TYPE = 'application/vnd.ontos.search+json';

/** Who is asking: the signed-in state, the company cookie and the Market cookie. */
export const SearchAudienceSchema = Schema.Struct({
  company: Schema.OptionFromNullOr(Schema.String),
  market: Schema.OptionFromNullOr(Schema.String),
  signedIn: Schema.Boolean,
});
const audienceEncoder = Schema.encodeResult(SearchAudienceSchema);
export const encodeAudience = (audience: SearchAudience) => Result.getOrThrow(audienceEncoder(audience));
const audienceDecoder = Schema.decodeResult(SearchAudienceSchema);
export const decodeAudience = (audience: typeof SearchAudienceSchema.Encoded) =>
  Result.getOrThrow(audienceDecoder(audience));
export type SearchAudience = typeof SearchAudienceSchema.Type;

const language = Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(64));
const representable = Schema.makeFilter((value: string) => value.isWellFormed() && !value.includes('\u0000'));
const text = Schema.String.check(Schema.isMaxLength(200), representable);
const cursor = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024), representable);
export const isSearchText = Schema.is(text);
export const isSearchCursor = Schema.is(cursor);

/** The question the browser asks, and the one the BFF answers. */
export const SearchQuestionSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('suggestions'),
    language,
    query: text.check(Schema.isMinLength(1)),
  }),
  Schema.Struct({
    kind: Schema.Literal('full'),
    language,
    query: text.check(Schema.isMinLength(1)),
  }),
  Schema.Struct({
    cursor: Schema.optionalKey(cursor),
    filters: StorefrontSearchFiltersSchema,
    kind: Schema.Literal('list'),
    language,
    query: text,
    sort: Schema.optionalKey(StorefrontSearchSortSchema),
  }),
]);
export type SearchQuestion = typeof SearchQuestionSchema.Type;

export const SearchIdentitySchema = Schema.Struct({
  audience: SearchAudienceSchema,
  question: SearchQuestionSchema,
});
export type SearchIdentity = typeof SearchIdentitySchema.Type;

const encodeIdentity = Schema.encodeResult(Schema.fromJsonString(SearchIdentitySchema));

/** The text of an identity: the schema fixes the field order, so equal identities give equal keys. */
export const identityKey = (identity: SearchIdentity): string => Result.getOrThrow(encodeIdentity(identity));

/** Why the BFF could not answer the exact question asked. */
export const SearchRefusalSchema = Schema.Literals([
  'ACCESS_DENIED',
  'COMPANY_REQUIRED',
  'MARKET_REQUIRED',
  'PRODUCT_DATA_UNAVAILABLE',
  'REQUEST_INVALID',
  'REQUEST_TOO_LARGE',
  'SEARCH_REFUSED',
  'SEARCH_RESTART_REQUIRED',
  'SEARCH_UNAVAILABLE',
  'SIGN_IN_REQUIRED',
]);
export type SearchRefusal = typeof SearchRefusalSchema.Type;

const sameKind = Schema.makeFilter(
  ({ identity, kind }: { readonly identity: SearchIdentity; readonly kind: string }) => kind === identity.question.kind,
);

export const SearchAnswerSchema = Schema.Union([
  Schema.Struct({
    answer: StorefrontSearchSuggestionsResponseSchema,
    identity: SearchIdentitySchema,
    kind: Schema.Literal('suggestions'),
    outcome: Schema.Literal('ANSWER'),
  }).check(sameKind),
  Schema.Struct({
    answer: StorefrontSearchResponseSchema,
    identity: SearchIdentitySchema,
    kind: Schema.Literal('full'),
    outcome: Schema.Literal('ANSWER'),
  }).check(sameKind),
  Schema.Struct({
    answer: StorefrontProductSearchResponseSchema,
    identity: SearchIdentitySchema,
    kind: Schema.Literal('list'),
    outcome: Schema.Literal('ANSWER'),
  }).check(sameKind),
  Schema.Struct({
    identity: SearchIdentitySchema,
    outcome: Schema.Literal('REFUSED'),
    reason: SearchRefusalSchema,
  }),
]);
export type SearchAnswer = typeof SearchAnswerSchema.Type;
