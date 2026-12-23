import { Option, Redacted, Schema, Struct } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  GuestPreviewRequestSchema,
  GuestPreviewResultSchema,
  PREVIEW_PARSE_OPTIONS,
  StaffPreviewAuthorizeRequestSchema,
  StaffPreviewAuthorizeResultSchema,
} from '@app/commerce-search-contracts/domain/preview';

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

  it('accepts one real signed-in Retail or B2B selection, never both or a made-up subject id', () => {
    const discoveryProof = `ccc:discovery:v1:${'a'.repeat(16)}.${'q'.repeat(24)}`;
    const retail = { discoveryProof, marketId: 'online-cz' };
    const b2b = { counterpartyId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', discoveryProof, marketId: 'online-cz' };
    for (const selection of [{ retail }, { b2b }]) {
      const selected = { ...request, ...selection };
      expect(Option.isNone(staff(selected))).toBe(true);
      expect(Option.getOrThrow(guest({ proof, request: selected })).request).toEqual(selected);
    }
    expect(Option.isNone(staff({ ...request, b2b, retail }))).toBe(true);
    expect(Option.isNone(guest({ proof, request: { ...request, b2b, retail } }))).toBe(true);
    // A raw customer selector is refused: only the owner's opaque proof may name the signed-in context.
    expect(
      Option.isNone(
        guest({
          proof,
          request: { ...request, retail: { ...retail, retailProfileId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } },
        }),
      ),
    ).toBe(true);
    expect(
      Option.isNone(guest({ proof, request: { ...request, b2b: { ...b2b, discoveryProof: 'not-a-proof' } } })),
    ).toBe(true);
  });

  it('releases only an empty outcome or two complete comparison sides', () => {
    const live = { groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'], productRefs: [], total: 0 };
    const comparison = { kind: 'comparison', live, proposed: live };
    expect(
      Option.isSome(
        result({ ...comparison, proposed: { ...live, groupOrder: ['CONTENT', 'CATEGORIES', 'PRODUCTS'] } }),
      ),
    ).toBe(true);
    const { groupOrder: _order, ...unordered } = live;
    expect(Option.isNone(result({ ...comparison, live: unordered }))).toBe(true);
    expect(Option.isNone(result({ ...comparison, live: { ...live, groupOrder: ['PRODUCTS', 'CONTENT'] } }))).toBe(true);
    expect(Option.isSome(result({ kind: 'empty_query' }))).toBe(true);
    expect(Option.isSome(result(comparison))).toBe(true);
    expect(Option.isNone(result({ ...comparison, live: { ...live, facets: { state: 'unavailable' } } }))).toBe(true);
    expect(Option.isNone(result({ ...comparison, proposed: { ...live, next: 'cursor' } }))).toBe(true);
    expect(Option.isNone(result({ ...comparison, proof }))).toBe(true);
  });

  it('explains one Product per side by position, pin and public reasons only', () => {
    const productRef = {
      moduleId: 'commerce.catalog',
      resourceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      resourceType: 'commerce.catalog.product',
      tenantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    };
    expect(Option.isSome(staff({ ...request, explain: productRef }))).toBe(true);
    expect(
      Option.isNone(staff({ ...request, explain: { ...productRef, resourceType: 'commerce.catalog.variant' } })),
    ).toBe(true);
    const reason = { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'typo' };
    const merchandising = { boosts: ['summer-lift'], buries: [], clamped: false };
    const withheld = { kind: 'in_answer', matches: [{ queryTerms: ['tabel'], reason }], pinned: false, position: 3 };
    const shown = { ...withheld, merchandising };
    const absent = { kind: 'not_in_answer' };
    const explanation = { kind: 'explanation', live: shown, proposed: absent };
    expect(Option.isSome(result(explanation))).toBe(true);
    // Without the right to the merchandising rules the answer has no merchandising at all.
    expect(Option.isSome(result({ ...explanation, live: withheld }))).toBe(true);
    for (const invalid of [
      { ...explanation, live: { ...shown, position: 0 } },
      { ...explanation, live: { ...shown, position: 25 } },
      { ...explanation, live: { ...shown, score: 1 } },
      { ...explanation, live: { ...shown, merchandising: { ...merchandising, boosts: [''] } } },
      { ...explanation, live: { ...shown, merchandising: Struct.omit(merchandising, ['buries']) } },
      { ...explanation, live: { ...shown, merchandising: Struct.omit(merchandising, ['clamped']) } },
      { ...explanation, live: { ...withheld, boosts: [] } },
      { ...explanation, proposed: { ...absent, reason: 'hidden' } },
      {
        ...explanation,
        live: { ...shown, matches: [{ queryTerms: [], reason: { ...reason, field: 'INTERNAL_NOTE' } }] },
      },
    ]) {
      expect(Option.isNone(result(invalid))).toBe(true);
    }
  });
});
