import { ContentExternalDomainsResponseSchema } from '@app/content-contracts/content-external-domains';
import { ContentRevisionPreviewResponseSchema } from '@app/content-contracts/content-revision-preview';
import type { PublishedContentResponse } from '@app/content-contracts/published-content';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { createHash, randomUUID } from 'node:crypto';

import { linkTo, paragraph, toUrl } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import { ChangeExternalDomainResultSchema } from '../../shared/action-contracts.ts';
import { OutboxPayloadSchema } from '../../shared/outbox/commerce-content-external-domain-changed-v1.ts';
import { acceptedBody, nativeServices } from '../support/production-http.fixture.ts';
import { asJson, publishedTenant } from '../support/published.fixture.ts';
import type { PublishedTenant } from '../support/published.fixture.ts';
import { contentSignals } from '../support/reference-consumer.ts';
import { CONTENT_CAPABILITIES, grantContentCapabilities, insertRestrictedRole } from '../support/roles.fixture.ts';

/*
 * The Tenant's list of external hosts (#1455 R3, R4) over the module's production HTTP assembly with real SpiceDB
 * decisions and native PostgreSQL: who may decide a host, what is recorded, and what a published link shows on the next
 * read.
 */

const TOPIC = 'commerce.content.external-domain-changed.v1';
const sha256 = (host: string) => createHash('sha256').update(host).digest('hex');

const bannerTo = (url: string, headline = 'Care guide') => ({
  blocks: [{ blockId: 'banner', headline, link: { target: toUrl(url), text: 'How to care for oak' }, type: 'banner' }],
  title: headline,
});

/** The judged links of a published text, in the order they appear. */
const linksOf = (answer: PublishedContentResponse) =>
  answer.outcome === 'PUBLISHED'
    ? answer.blocks.flatMap((block) => {
        if (block.type === 'banner') {
          return block.link === undefined ? [] : [block.link];
        }
        return block.type === 'paragraph'
          ? block.spans.flatMap((span) => (span.type === 'link' ? [span.link] : []))
          : [];
      })
    : [];

/** The judged targets of a collection's entries. */
const entryTargetsOf = (answer: PublishedContentResponse) =>
  answer.outcome === 'PUBLISHED'
    ? answer.blocks.flatMap((block) => (block.type === 'collectionItem' ? [block.target] : []))
    : [];

const domainsTenant = Effect.fnUntraced(function* domainsTenant() {
  const content = yield* publishedTenant(makeContentApiRuntime);
  const { editor, post, publishedVariant, read, select } = content;

  const change = <Input>(input: Input, principal = editor, idempotencyKey?: string) =>
    post(principal, 'change-external-domain', asJson(input), idempotencyKey);
  const changed = <Input>(input: Input, principal = editor, idempotencyKey?: string) =>
    change(input, principal, idempotencyKey).pipe(
      Effect.flatMap((response) => acceptedBody(ChangeExternalDomainResultSchema, response)),
    );
  const domains = read(editor, 'content-external-domains', {}).pipe(
    Effect.flatMap((response) => acceptedBody(ContentExternalDomainsResponseSchema, response)),
  );

  /** A banner with one link, published and chosen for the home banner use. */
  const chosenBanner = Effect.fnUntraced(function* chosenBanner(url: string, useKey = 'home-banner') {
    const banner = yield* publishedVariant('BANNER', bannerTo(url));
    yield* select(banner, { useKey });
    return banner;
  });

  return { ...content, change, changed, chosenBanner, domains };
});

const allowing = (host: string) => ({ allowed: true, expectedVersion: 0, host });

const storedDocumentOf = (content: PublishedTenant, variantId: string) =>
  content.administrator`select id, document from content.content_revision
    where tenant_id = ${content.tenantId} and variant_id = ${variantId} order by sequence`.pipe(Effect.orDie);

describe('external hosts over the production HTTP assembly', () => {
  it.live(
    '1455-S07/S10/R3/R4 delivers a link while its exact host is allowed and stops on the next read after revocation',
    () =>
      Effect.gen(function* allowAndRevoke() {
        const content = yield* domainsTenant();
        const { changed, changes, chosenBanner, domains, editor, publishedVariant, read, select, shown } = content;
        const url = 'https://example.org/pruvodce';
        const banner = yield* chosenBanner(url);
        const sources = yield* publishedVariant('COLLECTION', {
          blocks: [{ blockId: 'source', label: 'Care at the source', target: toUrl(url), type: 'collectionItem' }],
          title: 'Sources',
        });
        yield* select(sources, { useKey: 'sources' });
        const entries = shown({ useKey: 'sources' }).pipe(Effect.map(entryTargetsOf));
        const stored = yield* storedDocumentOf(content, banner.variantId);

        const refused = { target: { type: 'external', usable: false }, text: 'How to care for oak' };
        const before = yield* shown({ useKey: 'home-banner' });
        expect(linksOf(before)).toEqual([refused]);
        // A collection's entry is judged like any other link.
        expect(yield* entries).toEqual([refused.target]);

        // Any spelling of the host decides the one canonical host.
        const allowed = yield* changed({ allowed: true, expectedVersion: 0, host: 'Example.ORG.' });
        expect(allowed).toEqual({ changePosition: expect.any(Number), version: 1 });
        const usable = yield* shown({ useKey: 'home-banner' });
        // Nothing says the site is endorsed, checked or reachable: the link is its address and that it may be used.
        expect(linksOf(usable)).toEqual([
          { target: { type: 'external', url, usable: true }, text: 'How to care for oak' },
        ]);
        expect(yield* entries).toEqual([{ type: 'external', url, usable: true }]);

        const revoked = yield* changed({ allowed: false, expectedVersion: 1, host: 'example.org' });
        expect(revoked).toEqual({ changePosition: expect.any(Number), version: 2 });
        const after = yield* shown({ useKey: 'home-banner' });
        // The same published revision, with no address and none in its place.
        expect(linksOf(after)).toEqual([refused]);
        expect(yield* entries).toEqual([refused.target]);
        expect(after).toMatchObject({ revisionRef: { resourceId: banner.revisionId } });
        expect(yield* storedDocumentOf(content, banner.variantId)).toEqual(stored);
        const preview = yield* read(editor, 'content-revision-preview', {
          contentId: banner.contentId,
          revisionId: banner.revisionId,
          variantId: banner.variantId,
        }).pipe(Effect.flatMap((response) => acceptedBody(ContentRevisionPreviewResponseSchema, response)));
        expect(preview.revision.document).toEqual(bannerTo(url));

        const decided = yield* domains;
        expect(decided.domains).toEqual([{ allowed: false, host: 'example.org', version: 2 }]);
        expect(decided.events).toEqual(
          [allowed, revoked].map(({ changePosition }, index) =>
            expect.objectContaining({
              allowed: index === 0,
              changePosition,
              host: 'example.org',
              principalId: editor.principalId,
            }),
          ),
        );

        // The feed and the signal name the host only by its key.
        const hostKey = sha256('example.org');
        const feed = yield* changes({ after: before.changePosition, context: {} });
        expect(feed.changes).toEqual(
          [allowed, revoked].map(({ changePosition }) => ({
            changePosition,
            hostKey,
            kind: 'EXTERNAL_DOMAIN_CHANGED',
          })),
        );
        expect(before.outcome === 'PUBLISHED' && before.dependencies.hostKeys).toEqual([hostKey]);
        const signals = (yield* contentSignals(content)).filter(({ topic }) => topic === TOPIC);
        const payloads = yield* Effect.forEach(
          signals,
          ({ payloadJson }) =>
            Schema.decodeUnknownEffect(OutboxPayloadSchema, { onExcessProperty: 'error' })(payloadJson),
          { concurrency: 1 },
        );
        expect(payloads).toEqual(
          [allowed, revoked].map(({ changePosition }) => ({
            changePosition,
            hostKey,
            tenantId: content.tenantId,
          })),
        );
        expect(signals.map(({ payloadJson }) => JSON.stringify(payloadJson)).join(',')).not.toContain('example.org');

        const audited = (yield* content.fixture.evidence).audits.filter(
          ({ eventType, targetResourceId }) => eventType === 'action.executed' && targetResourceId === 'example.org',
        );
        expect(audited.map(({ evidenceJson, principalId }) => ({ evidenceJson, principalId }))).toEqual(
          [
            { allowed: true, changePosition: allowed.changePosition, version: 1 },
            { allowed: false, changePosition: revoked.changePosition, version: 2 },
          ].map((recorded) => ({
            evidenceJson: expect.objectContaining({ ...recorded, host: 'example.org', outcome: 'APPLIED' }),
            principalId: editor.principalId,
          })),
        );
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1455-R3/R4 changes a host only from the version the caller read, and records each decision once',
    () =>
      Effect.gen(function* versions() {
        const content = yield* domainsTenant();
        const { change, changed, domains, editor } = content;
        const host = 'versions.example';
        const stateOf = Effect.all({
          decided: domains,
          signals: contentSignals(content).pipe(Effect.map((signals) => signals.filter((s) => s.topic === TOPIC))),
        });

        // A first refusal is a decision of its own: the host is listed and has a history.
        const idempotencyKey = randomUUID();
        const refusal = { allowed: false, expectedVersion: 0, host };
        const first = yield* changed(refusal, editor, idempotencyKey);
        expect(first).toEqual({ changePosition: expect.any(Number), version: 1 });
        const afterFirst = yield* stateOf;
        expect(afterFirst.decided.domains).toEqual([{ allowed: false, host, version: 1 }]);

        // The same request again answers what it answered; deciding the same again records nothing.
        expect(yield* changed(refusal, editor, idempotencyKey)).toEqual(first);
        expect(yield* changed({ allowed: false, expectedVersion: 1, host })).toEqual({ version: 1 });
        expect(yield* stateOf).toEqual(afterFirst);

        for (const stale of [
          { allowed: true, expectedVersion: 0, host },
          { allowed: false, expectedVersion: 2, host },
          { allowed: true, expectedVersion: 1, host: 'never-decided.example' },
        ]) {
          const response = yield* change(stale);
          expect(response.status, response.text).toBe(409);
          expect(response.body).toMatchObject({ code: 'stale_version' });
        }
        expect(yield* stateOf).toEqual(afterFirst);
        const audits = (yield* content.fixture.evidence).audits.filter(
          ({ eventType, targetResourceId }) => eventType === 'action.executed' && targetResourceId === host,
        );
        expect(audits.map(({ evidenceJson }) => evidenceJson)).toEqual(
          [
            { allowed: false, outcome: 'APPLIED', version: 1 },
            { allowed: false, outcome: 'UNCHANGED', version: 1 },
            { allowed: true, outcome: 'STALE', version: 1 },
            { allowed: false, outcome: 'STALE', version: 1 },
          ].map((recorded) => expect.objectContaining(recorded)),
        );
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1455-S09/S13/R3 judges a link by the one host it really names, and takes nothing else as a host or a link',
    () =>
      Effect.gen(function* judged() {
        const content = yield* domainsTenant();
        const { change, changed, chosenBanner, domains, editor, newVariant, post, publish, save, select, shown } =
          content;
        // A host is one exact plain name: no address, authority, port, wildcard or IP literal stands for one.
        for (const host of [
          'https://example.org',
          'example.org/',
          'example.org:443',
          'user@example.org',
          '*.example.org',
          '127.0.0.1',
          '[::1]',
          'example..org',
          'exa mple.org',
          '',
        ]) {
          const refused = yield* change({ allowed: true, expectedVersion: 0, host });
          expect(refused.status, `${host} ${refused.text}`).toBe(400);
        }
        expect((yield* domains).domains).toEqual([]);

        yield* changed({ allowed: true, expectedVersion: 0, host: 'example.org' });
        yield* changed({ allowed: true, expectedVersion: 0, host: 'BÜCHER.example' });
        expect((yield* domains).domains.map(({ host }) => host)).toEqual(['example.org', 'xn--bcher-kva.example']);

        // Neither plain HTTP on an allowed host nor an allowed name in userinfo is a link a draft may hold.
        const draft = yield* newVariant('BANNER');
        for (const url of [
          'http://example.org/zdroje',
          'https://example.org@evil.example/cesta',
          'https://example.org:8443/',
        ]) {
          const refused = yield* post(
            editor,
            'save-revision',
            asJson({ contentId: draft.contentId, document: bannerTo(url), variantId: draft.variantId }),
          );
          expect(refused.status, `${url} ${refused.text}`).toBe(400);
        }

        const spellings = [
          // Only the exact host that was allowed, however its URL is spelled.
          ['https://EXAMPLE.org./a?next=https://evil.example', 'https://example.org/a?next=https://evil.example'],
          ['https://example.org:443/b#@evil.example', 'https://example.org/b#@evil.example'],
          ['https://bücher.example/c', 'https://xn--bcher-kva.example/c'],
          // Another host each: a subdomain, a parent, a suffix, a prefix, a lookalike and a path.
          ['https://www.example.org/', undefined],
          ['https://org/', undefined],
          ['https://example.org.evil.example/', undefined],
          ['https://notexample.org/', undefined],
          ['https://\u0435xample.org/', undefined],
          ['https://evil.example/example.org', undefined],
        ] as const;
        const document = {
          blocks: [paragraph('links', ...spellings.map(([url]) => linkTo(toUrl(url))))],
          title: 'Sources',
        };
        const page = yield* newVariant('PAGE');
        yield* publish(page, yield* save(page, document));
        yield* select(page, { useKey: 'about-us' });
        expect(linksOf(yield* shown()).map(({ target }) => target)).toEqual(
          spellings.map(([, url]) =>
            url === undefined ? { type: 'external', usable: false } : { type: 'external', url, usable: true },
          ),
        );
        // Allowing a subdomain is its own decision, and it allows neither the parent nor a sibling.
        yield* changed({ allowed: true, expectedVersion: 0, host: 'shop.allowed.example' });
        yield* chosenBanner('https://allowed.example/');
        expect(linksOf(yield* shown({ useKey: 'home-banner' }))[0]?.target).toEqual({
          type: 'external',
          usable: false,
        });
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1455-R3 permits a host decision per host to its own administrator, and keeps it inside the Tenant',
    () =>
      Effect.gen(function* permitted() {
        const content = yield* domainsTenant();
        const { administrator, change, changed, chosenBanner, editor, read, shown, storefront, tenantId } = content;
        const another = yield* content.anotherTenant;
        yield* grantContentCapabilities(another, [
          { capabilityKeys: CONTENT_CAPABILITIES, principalId: another.manager.principalId },
        ]);
        // An administrator of one host only, who holds nothing that writes Content.
        const keeper = another.reader;
        yield* insertRestrictedRole(administrator, {
          capabilityKeys: ['commerce.content.external-domain.change'],
          principalId: keeper.principalId,
          recordKeys: ['keeper.example'],
          tenantId: another.tenantId,
        });
        yield* grantContentCapabilities(another, [
          { capabilityKeys: ['commerce.content.content.list'], principalId: keeper.principalId },
        ]);
        for (const host of ['shop.keeper.example', 'keeper.example.evil.example', 'evil.example']) {
          const refused = yield* change(allowing(host), keeper);
          expect(refused.status, `${host} ${refused.text}`).toBe(403);
        }
        expect(yield* changed(allowing('Keeper.Example.'), keeper)).toMatchObject({ version: 1 });
        const denied = (yield* another.evidence).audits.filter(
          ({ outcome, principalId }) => outcome === 'denied' && principalId === keeper.principalId,
        );
        expect(denied.map(({ evidenceJson, targetResourceId }) => ({ evidenceJson, targetResourceId }))).toEqual(
          ['shop.keeper.example', 'keeper.example.evil.example', 'evil.example'].map((host) => ({
            evidenceJson: expect.objectContaining({ allowed: true, host }),
            targetResourceId: host,
          })),
        );

        // The storefront client reads published text and decides nothing.
        const machine = yield* change(allowing('machine.example'), storefront);
        expect(machine.status, machine.text).toBe(403);

        // A host another Tenant allowed is not allowed here, and neither list shows the other.
        yield* chosenBanner('https://keeper.example/');
        expect(linksOf(yield* shown({ useKey: 'home-banner' }))[0]?.target).toEqual({
          type: 'external',
          usable: false,
        });
        const listed = yield* read(editor, 'content-external-domains', {});
        expect(listed.body).toEqual({ domains: [], events: [] });
        expect(another.tenantId).not.toBe(tenantId);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1455-R4 lets one of two decisions made from the same version win and records the other nowhere',
    () =>
      Effect.gen(function* concurrent() {
        const content = yield* domainsTenant();
        const { change, domains } = content;
        const race = (expectedVersion: number, host: string) =>
          Effect.all(
            [true, false].map((allowed) => change({ allowed, expectedVersion, host })),
            {
              concurrency: 'unbounded',
            },
          ).pipe(
            Effect.map((responses) => responses.map(({ status }) => status).toSorted((left, right) => left - right)),
          );

        expect(yield* race(0, 'first.example')).toEqual([200, 409]);
        const { domains: decided, events } = yield* domains;
        expect(decided).toMatchObject([{ host: 'first.example', version: 1 }]);
        expect(events.map(({ allowed }) => allowed)).toEqual(decided.map(({ allowed }) => allowed));
        const signals = (yield* contentSignals(content)).filter(({ topic }) => topic === TOPIC);
        expect(signals).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );
});
