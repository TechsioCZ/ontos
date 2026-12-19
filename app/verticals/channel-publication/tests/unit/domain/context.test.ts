import { DateTime, Effect, Predicate } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  compareContexts,
  contextIdentityKey,
  outputOf,
  requiredDimensions,
  validatePublicationContext,
  verifyContext,
} from '../../../src/domain/context.ts';
import type { ContextChange, ContextEvidence } from '../../../src/domain/context.ts';
import {
  application,
  earlier,
  encodedFeedContext,
  encodedSitemapContext,
  feedContext,
  later,
  legalEntity,
  malformed,
  now,
  otherApplication,
  sitemapContext,
} from './fixtures.ts';

const evidence = (override: Partial<ContextEvidence>): ContextEvidence => ({
  contractVersion: 'v1',
  dimension: 'STOREFRONT_APPLICATION',
  observedAt: now,
  owner: 'STOREFRONT_REGISTRY',
  reference: 'registry-read-1',
  verifiedValue: 'unset',
  ...override,
});

const fullSitemapEvidence = (validUntil?: DateTime.Utc): readonly ContextEvidence[] => {
  const bound = validUntil === undefined ? {} : { validUntil };
  return [
    evidence({
      dimension: 'STOREFRONT_APPLICATION',
      verifiedValue: `${application.storefrontApplicationId}|${application.storefrontAppId}`,
      ...bound,
    }),
    evidence({ dimension: 'CHANNEL', verifiedValue: 'B2C', ...bound }),
    evidence({ dimension: 'AUDIENCE', verifiedValue: 'PUBLIC', ...bound }),
    evidence({ dimension: 'SITE_SCOPE', owner: 'STOREFRONT_ADDRESSES', verifiedValue: 'obchod.cz|%2F', ...bound }),
  ];
};

const changedDimensions = (change: ContextChange) =>
  Predicate.isTagged(change, 'MaterialChange') ? change.dimensions : [];

describe('Publication Context (#1720)', () => {
  it.effect('accepts a feed of one language, one commercial scope and one recipient', () =>
    Effect.gen(function* checkFeed() {
      const context = yield* validatePublicationContext(feedContext());
      expect(outputOf(context)).toBe('HEUREKA');
    }),
  );

  it.effect('accepts a public B2B feed without a Counterparty or customer field', () =>
    Effect.gen(function* checkB2b() {
      const context = yield* validatePublicationContext(feedContext({ channel: 'B2B' }));
      expect(context.channel).toBe('B2B');
    }),
  );

  it.effect('refuses a customer, a Counterparty or any other field the context does not define', () =>
    Effect.gen(function* checkExtra() {
      const failure = yield* Effect.flip(
        validatePublicationContext(malformed({ ...encodedFeedContext(), counterpartyId: 'company-1' })),
      );
      expect(Predicate.isTagged(failure, 'PublicationContextInvalid')).toBe(true);
    }),
  );

  it.effect('refuses a non-public audience, a second currency and a malformed host', () =>
    Effect.gen(function* checkRefusals() {
      const audience = yield* Effect.flip(
        validatePublicationContext(malformed({ ...encodedFeedContext(), audience: 'COUNTERPARTY' })),
      );
      const currency = yield* Effect.flip(
        validatePublicationContext(
          malformed({
            ...encodedFeedContext(),
            commercial: { currency: 'EUR', marketId: 'm', sellingLegalEntityId: legalEntity },
          }),
        ),
      );
      const host = yield* Effect.flip(
        validatePublicationContext(
          malformed({ ...encodedSitemapContext(), siteArea: { host: 'Obchod.CZ:443', pathPrefix: '/' } }),
        ),
      );
      expect([audience, currency, host].every(Predicate.isTagged('PublicationContextInvalid'))).toBe(true);
    }),
  );

  it('keeps the identity of two targets of one format apart when any context dimension differs', () => {
    const base = contextIdentityKey(feedContext());
    const variants = [
      feedContext({ application: otherApplication }),
      feedContext({ channel: 'B2B' }),
      feedContext({ language: 'sk' }),
      feedContext({ output: 'ZBOZI' }),
      feedContext({ commercial: { currency: 'CZK', marketId: 'sk-market', sellingLegalEntityId: legalEntity } }),
    ];
    expect(new Set([base, ...variants.map(contextIdentityKey)]).size).toBe(variants.length + 1);
  });

  it('names the application, Channel, host and path of a sitemap, so each one alone makes another target', () => {
    const base = contextIdentityKey(sitemapContext());
    const variants = [
      sitemapContext({ siteArea: { host: 'obchod.sk', pathPrefix: '/' } }),
      sitemapContext({ siteArea: { host: 'obchod.cz', pathPrefix: '/b2b' } }),
      sitemapContext({ channel: 'B2B' }),
      sitemapContext({ application: otherApplication }),
    ];
    expect(new Set([base, ...variants.map(contextIdentityKey)]).size).toBe(variants.length + 1);
    expect(contextIdentityKey(sitemapContext())).toBe(base);
  });

  it('treats a separator inside a market name as data, never as a second component', () => {
    const forged = feedContext({
      commercial: { currency: 'CZK', marketId: 'a|b', sellingLegalEntityId: legalEntity },
    });
    const split = feedContext({
      commercial: { currency: 'CZK', marketId: 'a', sellingLegalEntityId: legalEntity },
    });
    expect(contextIdentityKey(forged)).not.toBe(contextIdentityKey(split));
  });

  it('calls a changed recipient, Storefront or commercial scope a material change and an equal context the same', () => {
    expect(Predicate.isTagged(compareContexts(feedContext(), feedContext()), 'SameContext')).toBe(true);
    const recipient = compareContexts(feedContext(), feedContext({ output: 'ZBOZI' }));
    expect(Predicate.isTagged(recipient, 'MaterialChange')).toBe(true);
    expect(recipient).toMatchObject({ dimensions: ['RECIPIENT'] });
    const storefront = compareContexts(feedContext(), feedContext({ application: otherApplication }));
    expect(changedDimensions(storefront)).toContain('STOREFRONT_APPLICATION');
    const market = compareContexts(
      feedContext(),
      feedContext({ commercial: { currency: 'CZK', marketId: 'other', sellingLegalEntityId: legalEntity } }),
    );
    expect(changedDimensions(market)).toEqual(['COMMERCIAL_SCOPE']);
  });

  it('calls a changed sitemap host, path prefix, Channel or application, and a changed feed language, a material change', () => {
    const sitemap = (override: Parameters<typeof sitemapContext>[0]) =>
      changedDimensions(compareContexts(sitemapContext(), sitemapContext(override)));
    expect(sitemap({ siteArea: { host: 'obchod.sk', pathPrefix: '/' } })).toEqual(['SITE_SCOPE']);
    expect(sitemap({ siteArea: { host: 'obchod.cz', pathPrefix: '/b2b' } })).toEqual(['SITE_SCOPE']);
    expect(sitemap({ channel: 'B2B' })).toEqual(['CHANNEL']);
    expect(sitemap({ application: otherApplication })).toEqual(['STOREFRONT_APPLICATION']);
    expect(changedDimensions(compareContexts(feedContext(), feedContext({ language: 'sk' })))).toEqual(['LANGUAGE']);
    expect(changedDimensions(compareContexts(feedContext(), feedContext({ channel: 'B2B' })))).toEqual([
      'CHANNEL',
      'COMMERCIAL_SCOPE',
    ]);
    expect(Predicate.isTagged(compareContexts(sitemapContext(), feedContext()), 'MaterialChange')).toBe(true);
  });

  it('is the same context exactly when the identity keys are equal', () => {
    const contexts = [
      feedContext(),
      feedContext({ language: 'sk' }),
      feedContext({ output: 'ZBOZI' }),
      feedContext({ channel: 'B2B' }),
      sitemapContext(),
      sitemapContext({ channel: 'B2B' }),
      sitemapContext({ siteArea: { host: 'obchod.sk', pathPrefix: '/' } }),
    ];
    for (const previous of contexts) {
      for (const next of contexts) {
        expect(Predicate.isTagged(compareContexts(previous, next), 'SameContext')).toBe(
          contextIdentityKey(previous) === contextIdentityKey(next),
        );
      }
    }
  });

  it('keeps a declared context unverified until the right owner names exactly its values', () => {
    const context = feedContext();
    expect(requiredDimensions(context)).toEqual([
      'STOREFRONT_APPLICATION',
      'CHANNEL',
      'AUDIENCE',
      'COMMERCIAL_SCOPE',
      'LANGUAGE',
    ]);
    expect(verifyContext(context, [], now)).toMatchObject({ missing: requiredDimensions(context), verified: false });
  });

  it('verifies a context only when every required dimension is confirmed for its own value by its own owner', () => {
    const context = sitemapContext();
    const confirmations: readonly ContextEvidence[] = [
      evidence({
        dimension: 'STOREFRONT_APPLICATION',
        verifiedValue: `${application.storefrontApplicationId}|${application.storefrontAppId}`,
      }),
      evidence({ dimension: 'CHANNEL', verifiedValue: 'B2C' }),
      evidence({ dimension: 'AUDIENCE', verifiedValue: 'PUBLIC' }),
      evidence({ dimension: 'SITE_SCOPE', owner: 'STOREFRONT_ADDRESSES', verifiedValue: 'obchod.cz|%2F' }),
    ];
    expect(verifyContext(context, confirmations, now)).toEqual({ conflicting: [], missing: [], verified: true });
    expect(verifyContext(context, confirmations.slice(0, 3), now)).toMatchObject({
      missing: ['SITE_SCOPE'],
      verified: false,
    });
  });

  it('never verifies the public audience from a declaration: the Registry has to confirm it', () => {
    const context = sitemapContext();
    const withoutAudience = [
      evidence({
        dimension: 'STOREFRONT_APPLICATION',
        verifiedValue: `${application.storefrontApplicationId}|${application.storefrontAppId}`,
      }),
      evidence({ dimension: 'CHANNEL', verifiedValue: 'B2C' }),
      evidence({ dimension: 'SITE_SCOPE', owner: 'STOREFRONT_ADDRESSES', verifiedValue: 'obchod.cz|%2F' }),
    ];
    expect(verifyContext(context, withoutAudience, now)).toMatchObject({ missing: ['AUDIENCE'], verified: false });
    expect(
      verifyContext(
        context,
        [...withoutAudience, evidence({ dimension: 'AUDIENCE', verifiedValue: 'COUNTERPARTY' })],
        now,
      ),
    ).toMatchObject({ conflicting: ['AUDIENCE'], verified: false });
  });

  it('lets one conflicting owner statement defeat a matching one, because disagreeing statements prove neither', () => {
    const context = sitemapContext();
    const result = verifyContext(
      context,
      [
        evidence({ dimension: 'CHANNEL', verifiedValue: 'B2C' }),
        evidence({ dimension: 'CHANNEL', reference: 'registry-read-2', verifiedValue: 'B2B' }),
      ],
      now,
    );
    expect(result.conflicting).toEqual(['CHANNEL']);
    expect(result.verified).toBe(false);
  });

  it('counts evidence past its own bound for nothing and reports the earliest bound of what verified', () => {
    const context = sitemapContext();
    expect(verifyContext(context, fullSitemapEvidence(), now)).not.toHaveProperty('validUntil');
    const bounded = verifyContext(context, fullSitemapEvidence(later), now);
    expect(bounded).toMatchObject({ validUntil: later, verified: true });
    const expired = verifyContext(context, fullSitemapEvidence(earlier), now);
    expect(expired).toMatchObject({ missing: requiredDimensions(context), verified: false });
    // The bound is inclusive of the instant itself: evidence valid until `now` no longer holds at `now`.
    expect(verifyContext(context, fullSitemapEvidence(now), now).verified).toBe(false);
    const mixed = [
      ...fullSitemapEvidence(later).slice(0, 3),
      evidence({
        dimension: 'SITE_SCOPE',
        owner: 'STOREFRONT_ADDRESSES',
        validUntil: DateTime.add(now, { minutes: 5 }),
        verifiedValue: 'obchod.cz|%2F',
      }),
    ];
    expect(verifyContext(context, mixed, now)).toMatchObject({
      validUntil: DateTime.add(now, { minutes: 5 }),
      verified: true,
    });
  });

  it('treats an owner result for a different selling context as a conflict, not as the target offer', () => {
    const context = feedContext();
    const result = verifyContext(
      context,
      [
        evidence({
          dimension: 'COMMERCIAL_SCOPE',
          owner: 'COMMERCE_MARKET_CATALOG',
          verifiedValue: `${legalEntity}|B2C|another-market|CZK`,
        }),
      ],
      now,
    );
    expect(result.conflicting).toEqual(['COMMERCIAL_SCOPE']);
    expect(result.verified).toBe(false);
  });

  it('refuses evidence from an owner that does not own the dimension', () => {
    const context = sitemapContext();
    const result = verifyContext(
      context,
      [evidence({ dimension: 'SITE_SCOPE', owner: 'CONTENT', verifiedValue: 'obchod.cz|%2F' })],
      now,
    );
    expect(result.missing).toContain('SITE_SCOPE');
  });
});
