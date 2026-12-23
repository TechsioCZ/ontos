import { expect, it } from 'effect-rstest';
import { Option, Result, Schema } from 'effect';

import type { SearchAnswer, SearchIdentity } from '../../src/search/search-wire.ts';
import { identityKey, SearchAnswerSchema } from '../../src/search/search-wire.ts';

const decodeAnswer = Schema.decodeUnknownResult(Schema.fromJsonString(SearchAnswerSchema));

const product = (productId: string, name: string) => ({
  link: { state: 'available' as const, url: `https://shop.example.test/p/${productId}` },
  matches: [],
  name,
  productId,
});

type ProductItem = ReturnType<typeof product>;

const listAnswer = (items: readonly ProductItem[]): SearchAnswer => ({
  answer: {
    items,
    sort: 'RELEVANCE',
    state: 'results',
    total: 57,
  },
  identity: {
    audience: { company: Option.none<string>(), market: Option.some('cs-CZ'), signedIn: false },
    question: { filters: {}, kind: 'list', language: 'cs-CZ', query: 'kladivo', sort: 'RELEVANCE' },
  },
  kind: 'list',
  outcome: 'ANSWER',
});

const itemC = product('3f7a2e4c-1b2d-4c3e-8a9f-0b1c2d3e4f5a', 'C');
const itemA = product('5c8e1d2f-3a4b-4c5d-9e6f-1a2b3c4d5e6f', 'A');
const itemB = product('7a9b2c3d-4e5f-4a6b-8c7d-2e3f4a5b6c7d', 'B');

it('decodes a list answer with its items in the order answered and its exact total', () => {
  const answer = listAnswer([itemC, itemA, itemB]);
  const encoded = Result.getOrThrow(Schema.encodeResult(Schema.fromJsonString(SearchAnswerSchema))(answer));
  const decoded = Result.getOrThrow(decodeAnswer(encoded));
  expect(decoded).toEqual(answer);
  if (decoded.outcome !== 'ANSWER' || decoded.kind !== 'list' || decoded.answer.state !== 'results') {
    throw new Error('the answer is not a list result');
  }
  expect(decoded.answer.items.map(({ name }) => name)).toEqual(['C', 'A', 'B']);
  expect(decoded.answer.total).toBe(57);
});

type ListQuestion = Extract<SearchIdentity['question'], { kind: 'list' }>;

const baseQuestion: ListQuestion = {
  cursor: 'cursor-1',
  filters: { brandIds: ['5c8e1d2f-3a4b-4c5d-9e6f-1a2b3c4d5e6f'] },
  kind: 'list',
  language: 'cs-CZ',
  query: 'kladivo',
  sort: 'RELEVANCE',
};

const baseIdentity: SearchIdentity = {
  audience: { company: Option.some('company-1'), market: Option.some('cs-CZ'), signedIn: true },
  question: baseQuestion,
};

/** The same identity with exactly one field replaced. */
const withQuestion = (change: Partial<ListQuestion>): SearchIdentity => ({
  ...baseIdentity,
  question: { ...baseQuestion, ...change },
});
const withAudience = (change: Partial<SearchIdentity['audience']>): SearchIdentity => ({
  ...baseIdentity,
  audience: { ...baseIdentity.audience, ...change },
});

it('gives equal identities built separately the same key', () => {
  const twin: SearchIdentity = {
    audience: { company: Option.some('company-1'), market: Option.some('cs-CZ'), signedIn: true },
    question: {
      cursor: 'cursor-1',
      filters: { brandIds: ['5c8e1d2f-3a4b-4c5d-9e6f-1a2b3c4d5e6f'] },
      kind: 'list',
      language: 'cs-CZ',
      query: 'kladivo',
      sort: 'RELEVANCE',
    },
  };
  expect(identityKey(twin)).toBe(identityKey(baseIdentity));
});

it('gives a different key when the query changes', () => {
  expect(identityKey(withQuestion({ query: 'pilka' }))).not.toBe(identityKey(baseIdentity));
});

it('gives a different key when the language changes', () => {
  expect(identityKey(withQuestion({ language: 'en-GB' }))).not.toBe(identityKey(baseIdentity));
});

it('gives a different key when the signed-in state changes', () => {
  expect(identityKey(withAudience({ signedIn: false }))).not.toBe(identityKey(baseIdentity));
});

it('gives a different key when the company changes', () => {
  expect(identityKey(withAudience({ company: Option.some('company-2') }))).not.toBe(identityKey(baseIdentity));
});

it('gives a different key when the Market changes', () => {
  expect(identityKey(withAudience({ market: Option.some('en-GB') }))).not.toBe(identityKey(baseIdentity));
});

it('gives a different key when the sort changes', () => {
  expect(identityKey(withQuestion({ sort: 'TITLE_ASC' }))).not.toBe(identityKey(baseIdentity));
});

it('gives a different key when the filters change', () => {
  const filters = { categoryIds: ['7a9b2c3d-4e5f-4a6b-8c7d-2e3f4a5b6c7d'] };
  expect(identityKey(withQuestion({ filters }))).not.toBe(identityKey(baseIdentity));
});

it('gives a different key when the cursor changes', () => {
  expect(identityKey(withQuestion({ cursor: 'cursor-2' }))).not.toBe(identityKey(baseIdentity));
});

it('refuses an ANSWER whose kind differs from its question kind', () => {
  const answer = listAnswer([itemA]);
  const mismatched = {
    ...answer,
    identity: { ...answer.identity, question: { kind: 'full', language: 'cs-CZ', query: 'kladivo' } },
  };
  expect(Result.isFailure(decodeAnswer(mismatched))).toBe(true);
});

it('refuses a suggestions answer whose state is not a contract state', () => {
  const answer = {
    answer: { groups: [], state: 'results' },
    identity: {
      audience: { company: Option.none<string>(), market: Option.some('cs-CZ'), signedIn: false },
      question: { kind: 'suggestions', language: 'cs-CZ', query: 'kla' },
    },
    kind: 'suggestions',
    outcome: 'ANSWER',
  };
  expect(Result.isFailure(decodeAnswer(answer))).toBe(true);
});
