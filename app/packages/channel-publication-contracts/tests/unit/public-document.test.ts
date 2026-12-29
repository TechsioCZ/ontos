import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { CurrentSitemapTargetsResponseSchema } from '../../src/apis/current-sitemap-targets.ts';
import { PublicDocumentKeySchema, PublicDocumentUrlSchema, publicDocumentKeyOf } from '../../src/public-document.ts';

const isKey = Schema.is(PublicDocumentKeySchema);

describe('public document key', () => {
  it('accepts a URL-safe opaque value of at least 32 characters', () => {
    expect(isKey('Ab0_-'.repeat(8))).toBe(true);
  });

  it('refuses a short, long or non URL-safe value', () => {
    expect(isKey('a'.repeat(31))).toBe(false);
    expect(isKey('a'.repeat(100))).toBe(true);
    expect(isKey('a'.repeat(101))).toBe(false);
    expect(isKey(`${'a'.repeat(32)}/`)).toBe(false);
  });
});

describe('current sitemap documents', () => {
  const key = 'Ab0_-'.repeat(8);
  const route = `/channel-publication/public/${key}`;
  const documentUrl = `https://documents.example/channel-publication-api${route}`;
  const target = { documentUrl, pathPrefix: '/shop' };
  const current = {
    _tag: 'CURRENT',
    application: {
      storefrontAppId: 'shop-cz',
      storefrontApplicationId: '0197a000-0000-7000-8000-000000000001',
      tenantId: '0197a000-0000-7000-8000-000000000002',
    },
    channel: 'B2C',
    host: 'shop.example',
    targets: [target],
  };

  it('keeps the URL on the protected wire and redacts it when the decoded answer is logged', () => {
    const answer = Schema.decodeUnknownSync(CurrentSitemapTargetsResponseSchema)(current);
    expect(JSON.stringify(answer)).not.toContain(key);
    expect(Schema.encodeSync(CurrentSitemapTargetsResponseSchema)(answer)).toMatchObject({ targets: [target] });
    expect(publicDocumentKeyOf(documentUrl)).toBe(key);
    expect(publicDocumentKeyOf(`http://localhost:3000${route}`)).toBe(key);
  });

  it('rejects ambiguous or empty current answers and addresses outside the document route', () => {
    const decode = Schema.decodeUnknownOption(CurrentSitemapTargetsResponseSchema);
    for (const targets of [[], [target, target]]) {
      expect(Option.isNone(decode({ ...current, targets }))).toBe(true);
    }
    for (const url of [
      `https://documents.example/${key}`,
      `http://documents.example${route}`,
      `https://staff@documents.example${route}`,
      `${documentUrl}/parts/sitemap-part.xml`,
      `${documentUrl}?next=elsewhere`,
      `${documentUrl}#fragment`,
      `${documentUrl}/`,
      `${documentUrl}%2f`,
    ]) {
      expect(Schema.is(PublicDocumentUrlSchema)(url)).toBe(false);
    }
  });
});
