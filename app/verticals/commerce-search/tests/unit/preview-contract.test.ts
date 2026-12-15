import { Option, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  GuestPreviewRequestSchema,
  GuestPreviewResultSchema,
  PREVIEW_PARSE_OPTIONS,
  StaffPreviewAuthorizeRequestSchema,
  StaffPreviewAuthorizeResultSchema,
} from '../../shared/apis/preview.ts';

const request = {
  executionNonce: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  intent: { kind: 'full_search', languageTag: 'en', purpose: 'text', query: ' table ' },
  revisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  storefrontAppId: 'kitchen-shop',
};
const proof = 'opaque-proof';
const staff = Schema.decodeUnknownOption(StaffPreviewAuthorizeRequestSchema, PREVIEW_PARSE_OPTIONS);
const guest = Schema.decodeUnknownOption(GuestPreviewRequestSchema, PREVIEW_PARSE_OPTIONS);
const result = Schema.decodeUnknownOption(GuestPreviewResultSchema, PREVIEW_PARSE_OPTIONS);

describe('governed preview contracts', () => {
  it('carries only a redacted proof and the unchanged request into Guest execution', () => {
    const receipt = Schema.decodeUnknownSync(StaffPreviewAuthorizeResultSchema)(proof);
    expect(Redacted.isRedacted(receipt)).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain(proof);
    const decoded = Option.getOrThrow(guest({ proof, request }));
    expect(decoded.request).toEqual(Option.getOrThrow(staff(request)));
    expect(Redacted.value(decoded.proof)).toBe(Redacted.value(receipt));
    expect(Option.isNone(guest({ request }))).toBe(true);
    expect(Option.isNone(guest({ proof, request, subject: 'guest' }))).toBe(true);
  });

  it('rejects continuations, inconsistent purpose, credentials and missing or malformed nonces on either read', () => {
    const { executionNonce: _nonce, ...withoutNonce } = request;
    for (const invalid of [
      { ...request, intent: { ...request.intent, cursor: 'next' } },
      { ...request, intent: { ...request.intent, query: ' ' } },
      { ...request, credentials: 'session' },
      withoutNonce,
      { ...request, executionNonce: 'not-a-uuid' },
    ]) {
      expect(Option.isNone(staff(invalid))).toBe(true);
      expect(Option.isNone(guest({ proof, request: invalid }))).toBe(true);
    }
    expect(
      Option.isSome(staff({ ...request, intent: { ...request.intent, purpose: 'empty_query', query: ' ' } })),
    ).toBe(true);
  });

  it('releases only an empty outcome or two complete comparison sides', () => {
    const live = { facets: { groups: [], state: 'ready' }, productRefs: [], total: 0 };
    const comparison = { kind: 'comparison', live, proposed: live };
    expect(Option.isSome(result({ kind: 'empty_query' }))).toBe(true);
    expect(Option.isSome(result(comparison))).toBe(true);
    expect(Option.isNone(result({ ...comparison, live: { ...live, facets: { state: 'unavailable' } } }))).toBe(true);
    expect(Option.isNone(result({ ...comparison, proposed: { ...live, next: 'cursor' } }))).toBe(true);
    expect(Option.isNone(result({ ...comparison, proof }))).toBe(true);
  });
});
