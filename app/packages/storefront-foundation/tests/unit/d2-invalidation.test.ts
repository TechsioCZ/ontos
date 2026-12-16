import {
  advanceContentPosition,
  classifyContentFeedFailure,
  contentFeedAction,
  invalidateForAddressNotices,
  invalidateForContentChanges,
  settleContent,
} from '@app/storefront-foundation/changes';
import type { HeldIndex, HeldRepresentation } from '@app/storefront-foundation/changes';
import { StorefrontContentChangeSchema } from '@app/commerce-storefront-api-contracts/product-content';
import { ConsumerChangeNoticeSchema } from '@app/storefront-url-contracts/consumer';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { productTarget } from './support/routing-fixtures.ts';

const id = (n: number) => `0198c000-0000-7000-8000-0000000002${String(n).padStart(2, '0')}`;
const aboutCs = id(1);
const aboutDe = id(2);
const terms = id(3);
const hostKey = 'a'.repeat(64);
const change = Schema.decodeUnknownSync(StorefrontContentChangeSchema);
const notice = Schema.decodeUnknownSync(ConsumerChangeNoticeSchema);

const content = (
  contentId: string,
  useKey: string,
  variantId: string,
  extra: Partial<HeldRepresentation['content'] & object> = {},
) => ({
  contentId,
  dependsOn: [],
  hostKeys: [],
  revisionId: id(90),
  scope: { kind: 'TENANT' } as const,
  useKey,
  variantId,
  ...extra,
});
const page = (key: string, language: string, held: Partial<HeldRepresentation>): HeldRepresentation => ({
  alternates: [],
  key,
  language,
  target: productTarget(10),
  ...held,
});

// The Czech and the German page of one article, each offering the other in its head, and an unrelated terms page.
const csPage = page('about-cs', 'cs', {
  alternates: [{ key: 'about-de', language: 'de' }],
  content: content(aboutCs, 'about-us', id(11)),
});
const dePage = page('about-de', 'de', {
  alternates: [{ key: 'about-cs', language: 'cs' }],
  content: content(aboutDe, 'about-us', id(12)),
});
const termsPage = page('terms-cs', 'cs', { content: content(terms, 'terms', id(13)), target: productTarget(11) });
const index = (...representations: HeldRepresentation[]): HeldIndex => ({ complete: true, representations });
const held = index(csPage, dePage, termsPage);

const publication = (variantId: string, contentId: string, kind = 'PUBLICATION_CHANGED') =>
  change({ changePosition: 41, contentId, kind, revisionId: id(91), variantId });

describe('Content changes', () => {
  it('invalidate only the representation they name, and only check the head of the pages that offer it (B6, B7, D2-F07/F08)', () => {
    const result = invalidateForContentChanges(held, [publication(id(12), aboutDe)]);
    expect([...result.stale]).toEqual(['about-de']);
    expect([...result.headStale]).toEqual(['about-cs']);
    expect(result.widened).toBe(false);
    expect(result.stale.has('about-cs')).toBe(false);
    expect(result.stale.has('terms-cs')).toBe(false);
  });

  it('match a selection change by use, language and subject, and by the variants it names', () => {
    const selection = change({ changePosition: 42, kind: 'SELECTION_CHANGED', language: 'de', useKey: 'about-us' });
    expect([...invalidateForContentChanges(held, [selection]).stale]).toEqual(['about-de']);
    const other = change({ ...selection, language: 'sk' });
    expect([...invalidateForContentChanges(held, [other]).stale]).toEqual([]);
    const subject = change({ ...selection, subject: { productId: id(50) } });
    expect([...invalidateForContentChanges(held, [subject]).stale]).toEqual([]);
    const byVariant = change({ ...selection, language: 'sk', previousVariantId: id(13) });
    expect([...invalidateForContentChanges(held, [byVariant]).stale]).toEqual(['terms-cs']);
  });

  it('match an external domain by the host key and a reference binding by its Content', () => {
    const linked = index(
      csPage,
      page('terms-cs', 'cs', { content: content(terms, 'terms', id(13), { hostKeys: [hostKey] }) }),
    );
    const domain = change({ changePosition: 43, hostKey, kind: 'EXTERNAL_DOMAIN_CHANGED' });
    expect([...invalidateForContentChanges(linked, [domain]).stale]).toEqual(['terms-cs']);
    const bound = index(
      csPage,
      page('terms-cs', 'cs', { content: content(terms, 'terms', id(13), { dependsOn: [aboutCs] }) }),
    );
    const binding = publication(id(11), aboutCs, 'REFERENCE_BINDING_CHANGED');
    expect([...invalidateForContentChanges(bound, [binding]).stale].toSorted()).toEqual(['about-cs', 'terms-cs']);
  });

  it('widen to every held Content when the holder cannot prove its dependencies complete', () => {
    const result = invalidateForContentChanges({ ...held, complete: false }, [publication(id(99), id(98))]);
    expect([...result.stale].toSorted()).toEqual(['about-cs', 'about-de', 'terms-cs']);
    expect(result.widened).toBe(true);
  });

  it('are never completeness for Content selected in a Channel or Storefront scope: it is always invalidated and listed', () => {
    const scoped = page('shop-banner', 'cs', {
      content: content(id(4), 'banner', id(14), { scope: { kind: 'STOREFRONT' as const } }),
    });
    const result = invalidateForContentChanges(index(csPage, scoped), [publication(id(12), aboutDe)]);
    expect([...result.stale]).toEqual(['shop-banner']);
    expect([...result.unverifiableScope]).toEqual(['shop-banner']);
    expect(result.widened).toBe(true);
  });

  it('are exact for a Storefront scope whose own feed is read, and still unverifiable for a Channel scope whose feed is not', () => {
    const storefront = page('shop-banner', 'cs', {
      content: content(id(4), 'banner', id(14), { scope: { kind: 'STOREFRONT' as const } }),
    });
    const channel = page('channel-banner', 'cs', {
      content: content(id(5), 'channel-banner', id(15), { scope: { kind: 'CHANNEL' as const } }),
    });
    const result = invalidateForContentChanges(
      index(csPage, storefront, channel),
      [publication(id(12), aboutDe)],
      new Set(['STOREFRONT'] as const),
    );
    expect([...result.stale]).toEqual(['channel-banner']);
    expect([...result.unverifiableScope]).toEqual(['channel-banner']);
    expect(result.widened).toBe(true);
    // both pages of the article are held: an unheld alternate that states no Content would widen on its own
    const named = invalidateForContentChanges(
      index(csPage, dePage, storefront),
      [publication(id(14), id(4))],
      new Set(['STOREFRONT'] as const),
    );
    expect([...named.stale]).toEqual(['shop-banner']);
    expect(named.unverifiableScope.size).toBe(0);
    expect(named.widened).toBe(false);
  });

  it('name nothing when there are none, and a change to nothing held names nothing (B2: a rename is no change here)', () => {
    expect(invalidateForContentChanges(held, []).stale.size).toBe(0);
    expect(invalidateForContentChanges(held, [publication(id(77), id(78))]).stale.size).toBe(0);
  });

  it('only ever invalidate: the result has no way to serve, publish or restore anything (D2-F03, D2-F05)', () => {
    const result = invalidateForContentChanges(held, [publication(id(12), aboutDe), publication(id(12), aboutDe)]);
    expect(Object.keys(result).toSorted()).toEqual(['headStale', 'stale', 'unverifiableScope', 'widened']);
  });
});

describe('the concrete read after a signal', () => {
  it('drops a withdrawn Content even when a late publish signal named it (B3, B5)', () => {
    expect(settleContent({ revisionId: id(90) }, { kind: 'SELECTED_WITHDRAWN' })).toBe('DROP');
    expect(settleContent({ revisionId: id(90) }, { kind: 'NO_SELECTION' })).toBe('DROP');
  });

  it('renders from the read and never from the signal: the same revision is kept, another replaces it', () => {
    expect(settleContent({ revisionId: id(90) }, { kind: 'PUBLISHED', revisionId: id(90) })).toBe('KEEP');
    expect(settleContent({ revisionId: id(90) }, { kind: 'PUBLISHED', revisionId: id(91) })).toBe('REPLACE');
  });

  it('keeps an owner that could not say apart from a withdrawal: nothing is served and nothing deleted (B13, B14)', () => {
    for (const kind of ['UNAVAILABLE', 'CONFIGURATION_CONFLICT'] as const) {
      expect(settleContent({ revisionId: id(90) }, { kind })).toBe('UNVERIFIED');
    }
  });

  it('stops the context on a refusal, as the feed does, and never keeps a text it cannot prove (m6)', () => {
    expect(settleContent({ revisionId: id(90) }, { kind: 'FORBIDDEN' })).toBe('STOP');
    expect(contentFeedAction('FORBIDDEN').derivedContent).toBe('STOP');
    // no revision on either side is no proof that they are the same text
    expect(settleContent({}, { kind: 'PUBLISHED', revisionId: id(90) })).toBe('REPLACE');
    expect(settleContent({ revisionId: id(90) }, { kind: 'PUBLISHED' })).toBe('UNVERIFIED');
    expect(settleContent({}, { kind: 'PUBLISHED' })).toBe('UNVERIFIED');
  });

  it('does not let a late or repeated publish signal revive anything: only the read decides (B3, B5)', () => {
    const publish = publication(id(12), aboutDe);
    // the signal names the German text again after its withdrawal, as often as it is delivered
    for (const delivered of [[publish], [publish, publish], [publish]]) {
      expect(invalidateForContentChanges(held, delivered).stale.has('about-de')).toBe(true);
      expect(settleContent({ revisionId: id(90) }, { kind: 'SELECTED_WITHDRAWN' })).toBe('DROP');
    }
  });
});

describe('the Content feed', () => {
  it('restarts from the first page on 409 and drops derived Content only, keeping every address (B26)', () => {
    expect(classifyContentFeedFailure(409, 'CONTENT_CHANGES_RESTART_REQUIRED', {})).toBe('RESTART_REQUIRED');
    expect(classifyContentFeedFailure(400, 'REQUEST_INVALID', { cursor: 'sealed' })).toBe('RESTART_REQUIRED');
    expect(classifyContentFeedFailure(400, 'REQUEST_INVALID', { after: 41 })).toBe('RESTART_REQUIRED');
    expect(contentFeedAction('RESTART_REQUIRED')).toEqual({
      addressHistory: 'KEEP',
      derivedContent: 'DROP',
      restartBound: 3,
      restartFromFirstPage: true,
      retry: 'AT_ONCE',
      serveHeld: false,
    });
  });

  it('is no restart when the request carried no cursor and no position: a bad parameter is a caller error (M3)', () => {
    for (const request of [{}, { after: 0 }]) {
      expect(classifyContentFeedFailure(400, 'REQUEST_INVALID', request)).toBe('CALLER_ERROR');
    }
    expect(classifyContentFeedFailure(409, 'CONTENT_CHANGES_RESTART_REQUIRED', {})).toBe('RESTART_REQUIRED');
    const action = contentFeedAction('CALLER_ERROR');
    expect(action).toEqual({
      addressHistory: 'KEEP',
      derivedContent: 'HOLD_UNVERIFIED',
      restartBound: 0,
      restartFromFirstPage: false,
      retry: 'AFTER_CORRECTION',
      serveHeld: false,
    });
  });

  it('bounds the restarts in a row: past the bound it holds unverified instead of dropping and starting again (M3)', () => {
    const bound = contentFeedAction('RESTART_REQUIRED').restartBound;
    expect(contentFeedAction('RESTART_REQUIRED', bound - 1).restartFromFirstPage).toBe(true);
    const past = contentFeedAction('RESTART_REQUIRED', bound);
    expect(past).toMatchObject({ derivedContent: 'HOLD_UNVERIFIED', restartFromFirstPage: false, retry: 'LATER' });
    expect(past.serveHeld).toBe(false);
  });

  it('stops the context on 403 and holds unverified on 503 or anything unreadable, never serving held Content', () => {
    expect(classifyContentFeedFailure(403, undefined, {})).toBe('FORBIDDEN');
    expect(classifyContentFeedFailure(503, 'CONTENT_UNAVAILABLE', {})).toBe('UNAVAILABLE');
    expect(classifyContentFeedFailure(500, undefined, {})).toBe('UNAVAILABLE');
    expect(contentFeedAction('FORBIDDEN')).toMatchObject({
      addressHistory: 'KEEP',
      derivedContent: 'STOP',
      serveHeld: false,
    });
    expect(contentFeedAction('UNAVAILABLE')).toMatchObject({
      addressHistory: 'KEEP',
      derivedContent: 'HOLD_UNVERIFIED',
      retry: 'LATER',
      serveHeld: false,
    });
  });

  it('commits a position only forwards, takes a duplicate once, and a page before it is a restart (B25)', () => {
    expect(advanceContentPosition(undefined, 40)).toEqual({ commit: 40, regressed: false });
    expect(advanceContentPosition(40, 41)).toEqual({ commit: 41, regressed: false });
    expect(advanceContentPosition(41, 41)).toEqual({ commit: 41, regressed: false });
    expect(advanceContentPosition(41, 40)).toEqual({ commit: 41, regressed: true });
  });
});

describe('address notices', () => {
  const moved = notice({
    kind: 'ADDRESS_CHANGED',
    language: 'de',
    position: 5,
    revision: 3,
    target: productTarget(10),
  });
  const addressed = index(csPage, dePage, termsPage);

  it('read the named language of the named target again and only check the heads that offer it (D2-F07)', () => {
    const result = invalidateForAddressNotices(addressed, [moved], { language: 'de' });
    expect([...result.stale]).toEqual(['about-de']);
    expect([...result.headStale]).toEqual(['about-cs']);
    expect(result.widened).toBe(false);
  });

  it('read a whole language again when a host, a language or the profile changed, and the heads that offer it (R2-03)', () => {
    const result = invalidateForAddressNotices(addressed, [notice({ kind: 'SCOPE_CHANGED', position: 6 })], {
      language: 'cs',
    });
    expect([...result.stale].toSorted()).toEqual(['about-cs', 'terms-cs']);
    expect([...result.headStale]).toEqual(['about-de']);
    expect(result.widened).toBe(true);
  });

  it('widen to everything when the holder cannot prove its index complete, and do nothing without a notice', () => {
    expect(invalidateForAddressNotices({ ...addressed, complete: false }, [moved], { language: 'de' }).stale.size).toBe(
      3,
    );
    expect(invalidateForAddressNotices({ ...addressed, complete: false }, [], { language: 'de' }).stale.size).toBe(0);
  });
});

const unheldDe = (extra: Partial<HeldRepresentation['alternates'][number]> = {}) =>
  page('about-cs', 'cs', {
    alternates: [{ key: 'about-de', language: 'de', ...extra }],
    content: content(aboutCs, 'about-us', id(11)),
  });

describe('a head that offers a language the holder does not hold (M2, D2-F08, B6, AC4)', () => {
  it('is checked again when the address of the unheld language of its target moved or was retired', () => {
    const only = index(unheldDe(), termsPage);
    const moved = notice({
      kind: 'ADDRESS_CHANGED',
      language: 'de',
      position: 7,
      revision: 2,
      target: productTarget(10),
    });
    const result = invalidateForAddressNotices(only, [moved], { language: 'de' });
    expect([...result.stale]).toEqual([]);
    expect([...result.headStale]).toEqual(['about-cs']);
    const elsewhere = notice({
      kind: 'ADDRESS_CHANGED',
      language: 'de',
      position: 8,
      revision: 2,
      target: productTarget(11),
    });
    expect(invalidateForAddressNotices(only, [elsewhere], { language: 'de' }).headStale.size).toBe(0);
    const otherLanguage = notice({
      kind: 'ADDRESS_CHANGED',
      language: 'sk',
      position: 9,
      revision: 2,
      target: productTarget(10),
    });
    expect(invalidateForAddressNotices(only, [otherLanguage], { language: 'sk' }).headStale.size).toBe(0);
  });

  it('is checked again when the whole language was withdrawn, held or not', () => {
    const only = index(unheldDe(), termsPage);
    const result = invalidateForAddressNotices(only, [notice({ kind: 'SCOPE_CHANGED', position: 10 })], {
      language: 'de',
    });
    expect([...result.headStale]).toEqual(['about-cs']);
  });

  it('is checked again when a Content change names the unheld alternate by its variant or its Content', () => {
    const only = index(unheldDe({ contentId: aboutDe, variantId: id(12) }), termsPage);
    expect([...invalidateForContentChanges(only, [publication(id(12), aboutDe)]).headStale]).toEqual(['about-cs']);
    expect([...invalidateForContentChanges(only, [publication(id(12), id(99))]).headStale]).toEqual(['about-cs']);
    expect([...invalidateForContentChanges(only, [publication(id(98), aboutDe)]).headStale]).toEqual(['about-cs']);
    expect(invalidateForContentChanges(only, [publication(id(98), id(97))]).headStale.size).toBe(0);
    const binding = publication(id(12), aboutDe, 'REFERENCE_BINDING_CHANGED');
    expect([...invalidateForContentChanges(only, [binding]).headStale]).toEqual(['about-cs']);
  });

  it('is checked again for any publication when the holder cannot say which Content the alternate is', () => {
    const unrelated = publication(id(98), id(97));
    const result = invalidateForContentChanges(index(unheldDe(), termsPage), [unrelated]);
    expect([...result.stale]).toEqual([]);
    expect([...result.headStale]).toEqual(['about-cs']);
    expect(result.widened).toBe(true);
    // a holder that states the Content, or holds the alternate itself, is not widened
    const stated = invalidateForContentChanges(index(unheldDe({ contentId: aboutDe }), termsPage), [unrelated]);
    expect(stated.headStale.size).toBe(0);
    expect(stated.widened).toBe(false);
    const holding = invalidateForContentChanges(index(csPage, dePage, termsPage), [unrelated]);
    expect(holding.headStale.size).toBe(0);
    expect(holding.widened).toBe(false);
  });

  it('is checked again when the selection of its use changes in the language the head offers', () => {
    const only = index(unheldDe(), termsPage);
    const german = change({ changePosition: 50, kind: 'SELECTION_CHANGED', language: 'de', useKey: 'about-us' });
    expect([...invalidateForContentChanges(only, [german]).headStale]).toEqual(['about-cs']);
    const slovak = change({ ...german, language: 'sk' });
    expect(invalidateForContentChanges(only, [slovak]).headStale.size).toBe(0);
    const otherUse = change({ ...german, useKey: 'terms' });
    expect(invalidateForContentChanges(only, [otherUse]).headStale.size).toBe(0);
    const byVariant = change({
      changePosition: 51,
      kind: 'SELECTION_CHANGED',
      language: 'de',
      previousVariantId: id(12),
      useKey: 'other',
    });
    expect(
      invalidateForContentChanges(index(unheldDe({ variantId: id(12) })), [byVariant]).headStale.has('about-cs'),
    ).toBe(true);
  });
});

describe('what the Tenant feed cannot vouch for and what a text depends on (m1, m6)', () => {
  const storefront = page('shop-banner', 'cs', {
    content: content(id(4), 'banner', id(14), { scope: { kind: 'STOREFRONT' } }),
  });

  it('lists scoped text as stale even when the Tenant feed returned no change (m1)', () => {
    const result = invalidateForContentChanges(index(csPage, storefront), []);
    expect([...result.stale]).toEqual(['shop-banner']);
    expect([...result.unverifiableScope]).toEqual(['shop-banner']);
    expect(result.widened).toBe(true);
    const exact = invalidateForContentChanges(index(csPage, storefront), [], new Set(['STOREFRONT'] as const));
    expect(exact.stale.size).toBe(0);
    expect(exact.widened).toBe(false);
  });

  it('matches a selection change against what a text depends on, and a link against its linked targets (m6)', () => {
    const bound = index(
      csPage,
      page('terms-cs', 'cs', { content: content(terms, 'terms', id(13), { dependsOn: [id(77)] }) }),
    );
    const selection = change({
      changePosition: 60,
      kind: 'SELECTION_CHANGED',
      language: 'sk',
      previousVariantId: id(77),
      useKey: 'unrelated',
    });
    expect([...invalidateForContentChanges(bound, [selection]).stale]).toEqual(['terms-cs']);
    const linked = index(
      csPage,
      page('terms-cs', 'cs', {
        content: content(terms, 'terms', id(13), {
          linkedTargets: [
            { contentId: id(40), subjectKey: `commerce.catalog.product|${id(50)}`, useKey: 'size-guide' },
          ],
        }),
      }),
    );
    const guide = change({
      changePosition: 61,
      kind: 'SELECTION_CHANGED',
      language: 'sk',
      subject: { productId: id(50) },
      useKey: 'size-guide',
    });
    expect([...invalidateForContentChanges(linked, [guide]).stale]).toEqual(['terms-cs']);
    expect(invalidateForContentChanges(linked, [change({ ...guide, subject: { productId: id(51) } })]).stale.size).toBe(
      0,
    );
    expect([...invalidateForContentChanges(linked, [publication(id(41), id(40))]).stale]).toEqual(['terms-cs']);
  });
});
