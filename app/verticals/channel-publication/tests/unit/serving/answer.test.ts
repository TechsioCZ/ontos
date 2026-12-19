import { Stream } from 'effect';
import { expect, it } from 'effect-rstest';

import { InternalProblemCauseSchema, publicProblemOf } from '../../../src/eligibility/public-surface.ts';
import { PROBLEM_TEXT, answerFor, matchesEntityTag, refusalOutcomeOf } from '../../../src/serving/answer.ts';
import type { NotIssuedReason } from '../../../src/serving/answer.ts';
import { expectTagged } from '../../support/tagged.ts';

const tag = `"11111111-1111-4111-8111-111111111111.${'a'.repeat(64)}"`;

it('caches a document only as no-cache with a strong validator and its exact length', () => {
  const body = Stream.empty;
  expect(
    answerFor({
      _tag: 'Document',
      body,
      byteLength: 42,
      contentType: 'application/xml; charset=utf-8',
      entityTag: tag,
    }),
  ).toMatchObject({
    body,
    headers: {
      'cache-control': 'no-cache',
      'content-length': '42',
      'content-type': 'application/xml; charset=utf-8',
      etag: tag,
    },
    status: 200,
  });
  expect(answerFor({ _tag: 'NotModified', entityTag: tag })).toMatchObject({
    headers: { 'cache-control': 'no-cache', etag: tag },
    status: 304,
  });
});

it('never lets a refusal be stored and gives every temporary reason the same retryable 503', () => {
  const reasons: readonly NotIssuedReason[] = ['EVIDENCE_EXPIRED', 'INVALIDATED', 'NOT_ACTIVE', 'NOT_ISSUED'];
  const answers = reasons.map((reason) => answerFor({ _tag: 'NotIssued', reason }));
  for (const answer of [...answers, answerFor({ _tag: 'Unavailable' })]) {
    expect(answer).toMatchObject({
      headers: { 'cache-control': 'no-store' },
      kind: 'TemporarilyNotIssued',
      retryable: true,
      status: 503,
    });
  }
  expect(answerFor({ _tag: 'NotFound' })).toMatchObject({
    headers: { 'cache-control': 'no-store' },
    retryable: false,
    status: 404,
  });
  expect(answerFor({ _tag: 'MethodNotAllowed' })).toMatchObject({
    headers: { allow: 'GET', 'cache-control': 'no-store' },
    status: 405,
  });
});

it('states fixed problem texts that name no address, key, tenant or reason', () => {
  for (const { detail, title } of Object.values(PROBLEM_TEXT)) {
    expect(`${title} ${detail}`).not.toMatch(/[0-9a-f]{16}|tenant|target|revision|INVALIDATED|WITHDRAWN|SELECT/iu);
  }
});

it('compares If-None-Match weakly, over a list, and with the wildcard', () => {
  expect(matchesEntityTag(tag, tag)).toBe(true);
  expect(matchesEntityTag(`W/${tag}`, tag)).toBe(true);
  expect(matchesEntityTag(`"other", ${tag}`, tag)).toBe(true);
  expect(matchesEntityTag('*', tag)).toBe(true);
  expect(matchesEntityTag('"other"', tag)).toBe(false);
  expect(matchesEntityTag('', tag)).toBe(false);
});

it('turns a refusing serving decision into the one answer of its class and never into a retirement by guess', () => {
  expectTagged(refusalOutcomeOf('WITHDRAWN'), 'NotFound');
  for (const reason of ['EVIDENCE_EXPIRED', 'INVALIDATED', 'NOT_ACTIVE', 'NOT_ISSUED']) {
    expectTagged(refusalOutcomeOf(reason), 'NotIssued', { reason });
  }
  // A reason this code does not know is a temporary refusal: unknown never means gone.
  expectTagged(refusalOutcomeOf('SOMETHING_NEW'), 'Unavailable');
  expectTagged(refusalOutcomeOf(''), 'Unavailable');
  expect(answerFor(refusalOutcomeOf('WITHDRAWN'))).toMatchObject({
    headers: { 'cache-control': 'no-store' },
    kind: 'NotFound',
    status: 404,
  });
});

it('gives the public path the answer the public surface gives for every cause: one mapping, not two', () => {
  for (const cause of InternalProblemCauseSchema.literals) {
    // 404 for what is gone for this reader, 503 for what may be there again; nothing else, never a document.
    expect(answerFor(refusalOutcomeOf(cause)), cause).toMatchObject({
      status: publicProblemOf(cause) === 'NotFound' ? 404 : 503,
    });
  }
});
