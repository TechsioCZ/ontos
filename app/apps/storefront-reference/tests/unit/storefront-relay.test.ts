import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  SITEMAP_RELAY_CONTRACT,
  SITEMAP_RELAY_INDEX_FILE,
  SITEMAP_RELAY_STATEMENT_FILE,
  SitemapRelayPartFileSchema,
  SitemapRelayStatementSchema,
  sitemapRelayDirectory,
} from '../../src/bff/storefront-relay.ts';

/*
 * The relay contract a Storefront passes a sitemap through with (#2244, section 7 task 2). The target of a sitemap is
 * one per Site Scope, so the statement names the scope and the key of that target and nothing that changes when a
 * language or an address does.
 */

const statement = {
  application: { storefrontAppId: 'shop-cz', storefrontApplicationId: '0197a000-0000-7000-8000-000000000001' },
  contract: SITEMAP_RELAY_CONTRACT,
  documentKeyDigest: 'a'.repeat(64),
  host: 'obchod.cz',
  pathPrefix: '/',
};

describe('sitemap relay statement', () => {
  it('names the application, the Site Scope and the digest of the target key, and no language, address or revision', () => {
    expect(Object.keys(SitemapRelayStatementSchema.fields).toSorted()).toEqual([
      'application',
      'contract',
      'documentKeyDigest',
      'host',
      'pathPrefix',
    ]);
    expect(Schema.is(SitemapRelayStatementSchema)(statement)).toBe(true);
  });

  it('carries the digest of the key and never the key', () => {
    const isStatement = Schema.is(SitemapRelayStatementSchema);
    expect(isStatement({ ...statement, documentKeyDigest: 'A'.repeat(64) })).toBe(false);
    expect(isStatement({ ...statement, documentKeyDigest: 'a'.repeat(63) })).toBe(false);
    expect(isStatement({ ...statement, documentKeyDigest: 'Ab0_-'.repeat(8) })).toBe(false);
  });

  it('states the directory of the scope, below which the index and its parts stand side by side', () => {
    expect(sitemapRelayDirectory('obchod.cz', '/')).toBe('https://obchod.cz/');
    expect(sitemapRelayDirectory('obchod.cz', '/shop')).toBe('https://obchod.cz/shop/');
    expect(SITEMAP_RELAY_INDEX_FILE).toBe('sitemap.xml');
    expect(SITEMAP_RELAY_STATEMENT_FILE).toBe('.well-known/ontos-sitemap-relay.json');
    const isPart = Schema.is(SitemapRelayPartFileSchema);
    expect(isPart('sitemap-0197a000-1.xml')).toBe(true);
    expect(isPart('sitemap.xml')).toBe(false);
    expect(isPart('../sitemap-1.xml')).toBe(false);
  });
});
