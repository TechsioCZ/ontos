import {
  PublishedContentRequestSchema,
  PublishedContentResponseSchema,
} from '@app/content-contracts/published-content';
import { PublishedContentSetCursorSchema } from '@app/content-contracts/published-content-set';
import { targetOfContext } from '@app/content-contracts/scope';
import { ConfigProvider, Effect, Layer, Schema } from 'effect';
import { Aead, Mac, SecureRandom } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { ContentCursorRefused, openContentCursor, sealContentCursor } from '../../api/ingress/content-cursor.ts';
import type { ContentCursorBinding } from '../../api/ingress/content-cursor.ts';
import { mapContentReadFailure } from '../../api/ingress/content-outcome-mapping.ts';
import {
  ContentPositionRefused,
  contentPositionKey,
  openContentPosition,
  sealContentPosition,
} from '../../api/ingress/content-position.ts';
import { client, decodeJson, json, makeWire, unroutedStorefront } from './storefront-wire-edge.ts';
import type { OwnerRequest, Owners } from './storefront-wire-edge.ts';

/*
 * Scoped Content (#2231): `contentScope` on the five Content reads opts into the Channel's or the Storefront's own
 * Content. Absent, or `TENANT`, is the Tenant context of the frozen v1. Run on the real edge over scripted owners.
 */

const ScopeKindSchema = Schema.Literals(['CHANNEL', 'STOREFRONT', 'TENANT']);
type ScopeKind = typeof ScopeKindSchema.Type;

const contentId = '66666666-6666-4666-8666-666666666666';
const ref = (resourceType: string, tenantId: string) => ({
  moduleId: 'commerce.content',
  resourceId: contentId,
  resourceType: `commerce.content.${resourceType}`,
  tenantId,
});

const ContextSchema = Schema.Struct({
  channel: Schema.optionalKey(Schema.String),
  storefrontAppId: Schema.optionalKey(Schema.String.pipe(Schema.brand('StorefrontAppId'))),
});
type Context = typeof ContextSchema.Type;
const decodeContext = Schema.decodeUnknownSync(Schema.Struct({ context: ContextSchema }));

const contextOf = (request: OwnerRequest): Context => decodeContext(request.body).context;

const kindOfContext = ({ channel, storefrontAppId }: Context): ScopeKind => {
  if (storefrontAppId !== undefined) {
    return 'STOREFRONT';
  }
  return channel === undefined ? 'TENANT' : 'CHANNEL';
};

const contextsAsked = (calls: readonly OwnerRequest[], suffix: string): readonly Context[] =>
  calls.filter(({ pathname }) => pathname.endsWith(suffix)).map(contextOf);

const bodiesAsked = (calls: readonly OwnerRequest[], suffix: string) =>
  calls.filter(({ pathname }) => pathname.endsWith(suffix)).map(({ body }) => body);

/** The one published text whose title names the context it was asked in. */
const publishedFor = (request: OwnerRequest, tenantId = client.tenantId) => {
  const { context, language, use } = Schema.decodeUnknownSync(PublishedContentRequestSchema)(request.body);
  const publication = {
    blocks: [],
    catalogVerification: 'NOT_VERIFIED_BY_CONTENT',
    changePosition: 42,
    contentRef: ref('content', tenantId),
    dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
    kind: 'PAGE',
    language,
    matchedTarget: targetOfContext(context),
    outcome: 'PUBLISHED',
    revisionRef: ref('content-revision', tenantId),
    scope: targetOfContext(context),
    title: `Text of ${JSON.stringify(context)}`,
    titleSubjects: [],
    use,
    variantRef: ref('content-variant', tenantId),
  };
  return use.subject === undefined ? publication : { ...publication, subject: use.subject };
};

const setCursor = {
  changePosition: 42,
  language: 'cs-CZ',
  predicateRef: 'all',
  subjectKey: '',
  useKey: 'about-us',
};

const noProducts = () =>
  json(200, { channel: 'B2C', disclosableProductIds: [], marketId: client.tenantId, outcome: 'EVALUATED' });

/** Content as the owner answers each context; the lists carry a cursor so a page can be continued. */
const contentOwners: Owners = (request) => {
  if (request.pathname.endsWith('/reads/storefront-application-hosts')) {
    return unroutedStorefront();
  }
  if (request.pathname.endsWith('/reads/published-content')) {
    return json(200, publishedFor(request));
  }
  if (request.pathname.endsWith('/reads/published-content-set')) {
    return json(200, { changePosition: 42, entries: [], nextCursor: setCursor, traversalFinished: false });
  }
  if (request.pathname.endsWith('/reads/content-changes')) {
    return json(200, { changes: [], complete: true, nextPosition: 57 });
  }
  return request.pathname.endsWith('/reads/storefront-product-listing') ? noProducts() : undefined;
};

const DelegationSchema = Schema.Struct({
  audience: Schema.String,
  legalEntityScope: Schema.optionalKey(Schema.String),
});
const decodeDelegation = Schema.decodeUnknownSync(DelegationSchema);

const contentDelegations = (delegations: readonly Schema.Json[]) =>
  delegations
    .map((body) => decodeDelegation(body))
    .filter(({ audience }) => audience === 'content')
    .map(({ legalEntityScope }) => legalEntityScope);

const decodeTitle = Schema.decodeUnknownSync(Schema.Struct({ title: Schema.String }));
const decodeCode = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.String }));
const titleOf = (text: string) => decodeTitle(decodeJson(text)).title;
const codeOf = (text: string) => decodeCode(decodeJson(text)).code;

const readOf = (query: string) => ({
  channel: 'B2C' as const,
  method: 'GET' as const,
  path: `/contents/about-us?language=cs-CZ${query}`,
});

describe('Scoped Content reads (#2231)', () => {
  it.live('asks Content for the Tenant, the Channel or the Storefront context, with the delegation each needs', () =>
    Effect.gen(function* contexts() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, contentOwners);
      const titles = new Map<string, string>();
      for (const [name, query] of [
        ['absent', ''],
        ['TENANT', '&contentScope=TENANT'],
        ['CHANNEL', '&contentScope=CHANNEL'],
        ['STOREFRONT', '&contentScope=STOREFRONT'],
      ] as const) {
        const answer = yield* wire.send(readOf(query));
        expect([name, answer.status]).toStrictEqual([name, 200]);
        expect(decodeJson(answer.text)).not.toHaveProperty('page');
        titles.set(name, titleOf(answer.text));
      }
      expect(contextsAsked(wire.calls, '/reads/published-content')).toStrictEqual([
        {},
        {},
        { channel: 'B2C' },
        { channel: 'B2C', storefrontAppId: client.storefrontAppId },
      ]);
      expect(contentDelegations(wire.delegations)).toStrictEqual(['tenant', 'tenant', 'subject', 'subject']);
      // The legacy request and the explicit Tenant one are the same answer; Channel and Storefront texts differ.
      expect(titles.get('absent')).toBe(titles.get('TENANT'));
      expect(new Set(titles.values()).size).toBe(3);
    }),
  );

  it.live('derives the Product read of a scope from the same context', () =>
    Effect.gen(function* subjects() {
      const productId = '33333333-3333-4333-8333-333333333333';
      const withProduct: Owners = (request) => {
        if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
          return json(200, { channel: 'B2C', marketId: client.tenantId, outcome: 'DISCLOSABLE' });
        }
        return request.pathname.endsWith('/reads/customer-product-detail')
          ? json(200, { locale: 'cs-CZ', name: 'Židle', productId, translationStatus: 'PRESENT', variants: [] })
          : contentOwners(request);
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, withProduct);
      const answer = yield* wire.send({
        channel: 'B2C',
        method: 'GET',
        path: `/products/${productId}/contents/product-description?language=cs-CZ&contentScope=STOREFRONT`,
      });
      expect(answer.status).toBe(200);
      expect(contextsAsked(wire.calls, '/reads/published-content')).toStrictEqual([
        { channel: 'B2C', storefrontAppId: client.storefrontAppId },
      ]);
    }),
  );

  it.live(
    'refuses a client-supplied application or channel, an unknown scope and a repeated scope before any owner',
    () =>
      Effect.gen(function* refusals() {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, contentOwners);
        for (const query of [
          '&contentScope=GLOBAL',
          '&contentScope=storefront',
          '&contentScope=',
          '&contentScope=TENANT&contentScope=CHANNEL',
          '&contentScope=STOREFRONT&storefrontAppId=shop-b',
          '&contentScope=CHANNEL&channel=B2B',
          '&contentScope=STOREFRONT&appId=shop-b',
        ]) {
          const answer = yield* wire.send(readOf(query));
          expect([query, answer.status, codeOf(answer.text)]).toStrictEqual([query, 400, 'REQUEST_INVALID']);
        }
        expect(wire.calls).toStrictEqual([]);
        expect(contentDelegations(wire.delegations)).toStrictEqual([]);
      }),
  );

  it.live('keeps the routes to the B2C Channel: a B2B request of any scope is refused before an owner', () =>
    Effect.gen(function* business() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, contentOwners);
      for (const query of ['', '&contentScope=CHANNEL', '&contentScope=STOREFRONT']) {
        const answer = yield* wire.send({ ...readOf(query), channel: 'B2B' });
        expect([query, answer.status, codeOf(answer.text)]).toStrictEqual([query, 403, 'STOREFRONT_CHANNEL_FORBIDDEN']);
      }
      expect(bodiesAsked(wire.calls, '/reads/published-content')).toStrictEqual([]);
    }),
  );

  it.live('answers a scoped read the owner cannot give as unavailable, never with the Tenant text', () =>
    Effect.gen(function* outage() {
      const scopedOutage: Owners = (request) => {
        if (request.pathname.endsWith('/reads/published-content') && kindOfContext(contextOf(request)) !== 'TENANT') {
          return json(503, {
            _tag: 'PublishedContentUnavailableProblem',
            detail: 'unavailable',
            retryable: true,
            status: 503,
            title: 'unavailable',
            type: 'https://ontos.dev/problems/owner',
          });
        }
        return contentOwners(request);
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, scopedOutage);
      for (const scope of ['CHANNEL', 'STOREFRONT']) {
        const answer = yield* wire.send(readOf(`&contentScope=${scope}`));
        expect([scope, answer.status, codeOf(answer.text)]).toStrictEqual([scope, 503, 'CONTENT_UNAVAILABLE']);
      }
      expect(contextsAsked(wire.calls, '/reads/published-content').map(kindOfContext)).not.toContain('TENANT');
    }),
  );
});

const listOf = (query: string) => ({ channel: 'B2C' as const, method: 'GET' as const, path: `/contents?${query}` });
const changesOf = (query: string) => ({
  channel: 'B2C' as const,
  method: 'GET' as const,
  path: `/content-changes?${query}`,
});

const decodePage = Schema.decodeUnknownSync(
  Schema.Struct({ changePosition: Schema.Number, nextCursor: Schema.optionalKey(Schema.String) }),
);
const decodeFeed = Schema.decodeUnknownSync(Schema.Struct({ nextPosition: Schema.Number }));
const decodeBody = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const decodeObject = (text: string) => decodeBody(decodeJson(text));
const pageOf = (text: string) => decodePage(decodeJson(text));
const cursorOf = (page: { readonly nextCursor?: string }) => encodeURIComponent(page.nextCursor ?? 'missing');

const ownerNotFound = (tag: string) =>
  json(404, {
    _tag: tag,
    detail: 'not found',
    status: 404,
    title: 'not found',
    type: 'https://ontos.dev/problems/owner',
  });

/** Content's discovery page and feed no longer confirm the Storefront. */
const ownersWithoutScopedSets: Owners = (request) => {
  if (request.pathname.endsWith('/reads/published-content-set')) {
    return ownerNotFound('PublishedContentSetNotFoundProblem');
  }
  return request.pathname.endsWith('/reads/content-changes')
    ? ownerNotFound('ContentChangesNotFoundProblem')
    : contentOwners(request);
};

/** Content's feed answers that the position is ahead of every change. */
const ahead: Owners = (request) =>
  request.pathname.endsWith('/reads/content-changes')
    ? json(409, {
        _tag: 'ContentChangesPolicyConflictProblem',
        detail: 'ahead',
        status: 409,
        title: 'ahead',
        type: 'https://ontos.dev/problems/owner',
      })
    : contentOwners(request);

describe('Scoped Content lists and change feeds (#2231)', () => {
  it.live('binds a list cursor to its scope and Channel; a Tenant cursor stays plain', () =>
    Effect.gen(function* cursors() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, contentOwners);
      const legacy = yield* wire.send(listOf('limit=10'));
      expect(legacy.status).toBe(200);
      expect(decodeJson(legacy.text)).not.toHaveProperty('page');
      const tenant = pageOf(legacy.text);
      const channel = pageOf((yield* wire.send(listOf('limit=10&contentScope=CHANNEL'))).text);
      const storefront = pageOf((yield* wire.send(listOf('limit=10&contentScope=STOREFRONT'))).text);
      const answeredWith = (query: string) => wire.send(listOf(query)).pipe(Effect.map(({ status }) => status));
      expect(yield* answeredWith(`limit=10&cursor=${cursorOf(storefront)}&contentScope=STOREFRONT`)).toBe(200);
      expect(yield* answeredWith(`limit=10&cursor=${cursorOf(storefront)}&contentScope=CHANNEL`)).toBe(400);
      expect(yield* answeredWith(`limit=10&cursor=${cursorOf(storefront)}`)).toBe(400);
      expect(yield* answeredWith(`limit=10&cursor=${cursorOf(channel)}&contentScope=STOREFRONT`)).toBe(400);
      expect(yield* answeredWith(`limit=10&cursor=${cursorOf(tenant)}&contentScope=STOREFRONT`)).toBe(400);
      expect(yield* answeredWith(`limit=10&cursor=${cursorOf(tenant)}&contentScope=TENANT`)).toBe(200);
      expect(yield* answeredWith(`limit=10&cursor=${cursorOf(tenant)}`)).toBe(200);
    }),
  );

  it.live('answers the list and the change feed of the explicit Tenant exactly as those without a scope (#2365)', () =>
    Effect.gen(function* tenantDefault() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, contentOwners);
      for (const [request, read] of [
        [listOf('limit=10'), '/reads/published-content-set'],
        [changesOf('after=42'), '/reads/content-changes'],
      ] as const) {
        const absent = yield* wire.send(request);
        const explicit = yield* wire.send({ ...request, path: `${request.path}&contentScope=TENANT` });
        expect([read, absent.status, explicit.status]).toStrictEqual([read, 200, 200]);
        const { nextCursor: _absentCursor, ...absentBody } = decodeObject(absent.text);
        const { nextCursor: _explicitCursor, ...explicitBody } = decodeObject(explicit.text);
        // A cursor is sealed anew for every answer; the case above continues the list of one form with the other.
        expect(explicitBody).toStrictEqual(absentBody);
        // The owner is asked the same question, in the Tenant context.
        const [first, second] = bodiesAsked(wire.calls, read);
        expect(first).toMatchObject({ context: {} });
        expect(second).toStrictEqual(first);
      }
      expect(contentDelegations(wire.delegations)).toStrictEqual(['tenant', 'tenant', 'tenant', 'tenant']);
    }),
  );

  it.live('hands a scoped change position out bound to its scope and refuses it elsewhere, before the owner', () =>
    Effect.gen(function* positions() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, contentOwners);
      const tenant = pageOf((yield* wire.send(listOf('limit=10'))).text);
      const channel = pageOf((yield* wire.send(listOf('limit=10&contentScope=CHANNEL'))).text);
      const storefront = pageOf((yield* wire.send(listOf('limit=10&contentScope=STOREFRONT'))).text);
      expect(tenant.changePosition).toBe(42);
      expect(Number.isSafeInteger(storefront.changePosition)).toBe(true);
      expect(storefront.changePosition).not.toBe(42);
      expect(channel.changePosition).not.toBe(storefront.changePosition);
      const feedsAsked = () => bodiesAsked(wire.calls, '/reads/content-changes');
      const afterAnswered = (position: number, scope: string) =>
        wire.send(changesOf(`after=${position}&contentScope=${scope}`)).pipe(Effect.map(({ status }) => status));
      expect(yield* afterAnswered(storefront.changePosition, 'STOREFRONT')).toBe(200);
      expect(feedsAsked()).toMatchObject([
        { after: 42, context: { channel: 'B2C', storefrontAppId: client.storefrontAppId } },
      ]);
      expect(yield* afterAnswered(storefront.changePosition, 'CHANNEL')).toBe(400);
      expect(yield* afterAnswered(channel.changePosition, 'STOREFRONT')).toBe(400);
      expect(yield* afterAnswered(tenant.changePosition, 'STOREFRONT')).toBe(400);
      expect(yield* afterAnswered(tenant.changePosition, 'CHANNEL')).toBe(400);
      expect(feedsAsked()).toHaveLength(1);
      // The start of a feed is no position of any scope, so every scope may begin there.
      expect(yield* afterAnswered(0, 'STOREFRONT')).toBe(200);
      expect(yield* afterAnswered(0, 'CHANNEL')).toBe(200);
      // The Tenant feed is as it was: a plain number, and no scope in the owner's context.
      expect((yield* wire.send(changesOf('after=42'))).status).toBe(200);
      expect(feedsAsked().at(-1)).toMatchObject({ after: 42, context: {} });
    }),
  );

  it.live('hands the next position of a scoped feed out bound too', () =>
    Effect.gen(function* feed() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, contentOwners);
      const scoped = decodeFeed(decodeJson((yield* wire.send(changesOf('after=0&contentScope=STOREFRONT'))).text));
      expect(scoped.nextPosition).not.toBe(57);
      const tenant = decodeFeed(decodeJson((yield* wire.send(changesOf('after=0'))).text));
      expect(tenant.nextPosition).toBe(57);
      expect((yield* wire.send(changesOf(`after=${scoped.nextPosition}&contentScope=STOREFRONT`))).status).toBe(200);
      expect(bodiesAsked(wire.calls, '/reads/content-changes').at(-1)).toMatchObject({ after: 57 });
    }),
  );

  it.live(
    'tells a scoped feed that is ahead of every change to start again, with the owner asked for its own count',
    () =>
      Effect.gen(function* restart() {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ahead);
        for (const scope of ['CHANNEL', 'STOREFRONT']) {
          const kept = pageOf((yield* wire.send(listOf(`limit=10&contentScope=${scope}`))).text).changePosition;
          const feed = yield* wire.send(changesOf(`after=${kept}&contentScope=${scope}`));
          expect([scope, feed.status, codeOf(feed.text)]).toStrictEqual([
            scope,
            409,
            'CONTENT_CHANGES_RESTART_REQUIRED',
          ]);
        }
        // The owner was asked with its own counter, never the sealed position the client holds.
        expect(bodiesAsked(wire.calls, '/reads/content-changes')).toMatchObject([{ after: 42 }, { after: 42 }]);
      }),
  );

  it.live(
    'answers a Storefront the owner no longer confirms as STOREFRONT_NOT_CURRENT, on a scoped list and feed only',
    () =>
      Effect.gen(function* notCurrent() {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ownersWithoutScopedSets);
        for (const scope of ['CHANNEL', 'STOREFRONT']) {
          const listed = yield* wire.send(listOf(`contentScope=${scope}`));
          expect([scope, listed.status, codeOf(listed.text)]).toStrictEqual([scope, 403, 'STOREFRONT_NOT_CURRENT']);
          const feed = yield* wire.send(changesOf(`after=0&contentScope=${scope}`));
          expect([scope, feed.status, codeOf(feed.text)]).toStrictEqual([scope, 403, 'STOREFRONT_NOT_CURRENT']);
        }
        // The Tenant context has no such answer: its 404 stays what it was, an owner outage.
        expect(codeOf((yield* wire.send(listOf(''))).text)).toBe('CONTENT_UNAVAILABLE');
        expect(codeOf((yield* wire.send(changesOf('after=0'))).text)).toBe('CONTENT_UNAVAILABLE');
      }),
  );
});

describe('Scoped Content point reads carry the position of their scope (#2231, review M1)', () => {
  const productId = '33333333-3333-4333-8333-333333333333';
  const variantId = '44444444-4444-4444-8444-444444444444';
  const siblingId = '55555555-5555-4555-8555-555555555555';
  const decodePosition = Schema.decodeUnknownSync(Schema.Struct({ changePosition: Schema.Number }));
  const positionOf = (text: string) => decodePosition(decodeJson(text)).changePosition;
  const withProduct: Owners = (request) => {
    if (request.pathname.endsWith('/reads/storefront-product-visibility')) {
      return json(200, { channel: 'B2C', marketId: client.tenantId, outcome: 'DISCLOSABLE' });
    }
    return request.pathname.endsWith('/reads/customer-product-detail')
      ? json(200, {
          locale: 'cs-CZ',
          name: 'Židle',
          productId,
          translationStatus: 'PRESENT',
          variants: [{ variantId }, { variantId: siblingId }],
        })
      : contentOwners(request);
  };

  const sibling = {
    moduleId: 'commerce.catalog',
    resourceId: siblingId,
    resourceType: 'commerce.catalog.variant',
    tenantId: client.tenantId,
  };
  const wrongTenant = '50000000-0000-4000-8000-000000000022';
  const substitutions = {
    'a broader selection': { matchedTarget: { kind: 'TENANT' } },
    'an incompatible publication': { scope: { channel: 'B2B', kind: 'CHANNEL' } },
    'another Channel': { matchedTarget: { channel: 'B2B', kind: 'CHANNEL' } },
    'another Storefront': { matchedTarget: { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'other' } },
    'another visible Variant': { subject: sibling, use: { subject: sibling, useKey: 'care' } },
    language: { language: 'sk' },
    'the Content pin': { contentRef: { ...ref('content', client.tenantId), resourceId: siblingId } },
    'the Content Tenant': { contentRef: ref('content', wrongTenant) },
    'the editorial Variant Tenant': { variantRef: ref('content-variant', wrongTenant) },
    'the revision Tenant': { revisionRef: ref('content-revision', wrongTenant) },
    'the subject Tenant': { subject: { ...sibling, resourceId: variantId, tenantId: wrongTenant } },
    'the text subject': { subject: sibling },
    'the use key': { use: { subject: { ...sibling, resourceId: variantId }, useKey: 'guide' } },
    'the use subject': { use: { subject: sibling, useKey: 'care' } },
  };
  for (const [name, change] of Object.entries(substitutions)) {
    it.live(`refuses a published answer substituting ${name} before checking embedded Products`, () =>
      Effect.gen(function* mismatched() {
        const owners: Owners = (request) => {
          if (!request.pathname.endsWith('/reads/published-content')) {
            return withProduct(request);
          }
          const titleSubjects =
            name === 'the Content pin' ? [{ ...sibling, resourceType: 'commerce.catalog.product' }] : [];
          const publication = { ...publishedFor(request), titleSubjects, ...change };
          Schema.decodeUnknownSync(PublishedContentResponseSchema)(publication);
          return json(200, publication);
        };
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const scope = name === 'another Storefront' ? 'STOREFRONT' : 'CHANNEL';
        const path = `/products/${productId}/variants/${variantId}/contents/care?language=cs-CZ&contentScope=${scope}&contentId=${contentId}`;
        const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path });
        expect(answer.status, answer.text).toBe(503);
        expect(codeOf(answer.text)).toBe('CONTENT_UNAVAILABLE');
        expect(answer.text).not.toContain('Text of');
        expect(bodiesAsked(wire.calls, '/reads/published-content')).toHaveLength(1);
        expect(bodiesAsked(wire.calls, '/reads/storefront-product-listing')).toStrictEqual([]);
      }),
    );
  }

  it.live('allows broader editorial publications explicitly selected for the exact Storefront', () =>
    Effect.gen(function* widerScope() {
      for (const scope of [{ kind: 'TENANT' }, { channel: 'B2C', kind: 'CHANNEL' }] as const) {
        const owners: Owners = (request) =>
          request.pathname.endsWith('/reads/published-content')
            ? json(200, { ...publishedFor(request), scope })
            : withProduct(request);
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const path = `/products/${productId}/variants/${variantId}/contents/care?language=cs-CZ&contentScope=STOREFRONT&contentId=${contentId}`;
        const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path });
        expect(answer.status, answer.text).toBe(200);
        expect(decodeJson(answer.text)).toMatchObject({ contentId, subject: { variantId }, useKey: 'care' });
      }
    }),
  );

  it.live('seals the point read exactly as the list and the feed do, and never states the owner counter', () =>
    Effect.gen(function* sealed() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, withProduct);
      const reads = [
        `/contents/about-us?language=cs-CZ`,
        `/products/${productId}/contents/about-us?language=cs-CZ`,
        `/products/${productId}/variants/${variantId}/contents/about-us?language=cs-CZ`,
      ];
      for (const scope of ['CHANNEL', 'STOREFRONT'] as const) {
        const listed = pageOf((yield* wire.send(listOf(`limit=10&contentScope=${scope}`))).text).changePosition;
        expect(listed).not.toBe(42);
        for (const path of reads) {
          const answer = yield* wire.send({ channel: 'B2C', method: 'GET', path: `${path}&contentScope=${scope}` });
          expect([scope, path, answer.status]).toStrictEqual([scope, path, 200]);
          // The same item of the same scope states the same position on every read; none states the owner's counter.
          expect([scope, path, positionOf(answer.text)]).toStrictEqual([scope, path, listed]);
        }
      }
    }),
  );

  it.live('keeps the Tenant point read the plain number, and opens a scoped one only for its own scope', () =>
    Effect.gen(function* opens() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, withProduct);
      const tenantRead = yield* wire.send({ channel: 'B2C', method: 'GET', path: '/contents/about-us?language=cs-CZ' });
      expect(positionOf(tenantRead.text)).toBe(42);
      const read = yield* wire.send(readOf('&contentScope=STOREFRONT'));
      const kept = positionOf(read.text);
      const feedStatus = (position: number, scope: string) =>
        wire.send(changesOf(`after=${position}&contentScope=${scope}`)).pipe(Effect.map(({ status }) => status));
      expect(yield* feedStatus(kept, 'STOREFRONT')).toBe(200);
      expect(bodiesAsked(wire.calls, '/reads/content-changes')).toMatchObject([{ after: 42 }]);
      expect(yield* feedStatus(kept, 'CHANNEL')).toBe(400);
    }),
  );
});

/** A client of another Tenant, with an application of its own: the credential names its Tenant and Shell binds to it. */
const foreign = {
  principalId: '40000000-0000-4000-8000-0000000000bb',
  sellingLegalEntityId: '70000000-0000-4000-8000-0000000000bb',
  storefrontAppId: 'shop-sk',
  tenantId: '50000000-0000-4000-8000-0000000000bb',
};

/** Each Tenant's Content states a text that names its own Tenant and the context it was asked in. */
const perTenant: Owners = (request) => {
  const authorization = request.headers?.['authorization'] ?? '';
  const tenant = authorization === 'Bearer delegated' ? 'A' : `B (${authorization})`;
  if (request.pathname.endsWith('/reads/storefront-application-hosts')) {
    return unroutedStorefront(authorization === 'Bearer delegated' ? client : foreign);
  }
  if (request.pathname.endsWith('/reads/published-content')) {
    return json(200, {
      ...publishedFor(request, authorization === 'Bearer delegated' ? client.tenantId : foreign.tenantId),
      title: `Tenant ${tenant} ${JSON.stringify(contextOf(request))}`,
    });
  }
  return contentOwners(request);
};

describe('Scoped Content with the credential of another Tenant (#2231, review M3)', () => {
  const scopes = ['TENANT', 'CHANNEL', 'STOREFRONT'] as const;

  it.live('reads the Content of the Tenant of its own credential at every scope, never another Tenant’s', () =>
    Effect.gen(function* own() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, perTenant);
      const bearer = yield* wire.bearerFor(foreign, '60000000-0000-4000-8000-0000000000bb');
      for (const scope of scopes) {
        const mine = yield* wire.send({ ...readOf(`&contentScope=${scope}`) });
        const other = yield* wire.send({
          ...readOf(`&contentScope=${scope}`),
          headers: { authorization: `Bearer ${bearer}` },
        });
        expect([scope, mine.status, other.status]).toStrictEqual([scope, 200, 200]);
        expect(titleOf(mine.text)).toContain('Tenant A');
        expect(titleOf(other.text)).toContain(`Tenant B (Bearer delegated:${foreign.tenantId})`);
        expect(other.text).not.toContain('Tenant A');
      }
      // The context of the foreign Tenant's STOREFRONT read names its own application, never the first Tenant's.
      const asked = contextsAsked(wire.calls, '/reads/published-content');
      expect(asked.filter(({ storefrontAppId }) => storefrontAppId === foreign.storefrontAppId)).toHaveLength(1);
      expect(
        wire.calls
          .filter(({ headers }) => headers?.['authorization'] === `Bearer delegated:${foreign.tenantId}`)
          .map(({ body }) => JSON.stringify(body)),
      ).not.toContainEqual(expect.stringContaining(client.storefrontAppId));
      // A foreign credential cannot name the first Tenant's application or Channel as its own.
      const named = yield* wire.send({
        ...readOf(`&contentScope=STOREFRONT&storefrontAppId=${client.storefrontAppId}`),
        headers: { authorization: `Bearer ${bearer}` },
      });
      expect([named.status, codeOf(named.text)]).toStrictEqual([400, 'REQUEST_INVALID']);
    }),
  );

  it.live('refuses a cursor or a position of another Tenant, at every scope, before any owner is asked', () =>
    Effect.gen(function* handedOver() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, perTenant);
      const bearer = yield* wire.bearerFor(foreign, '60000000-0000-4000-8000-0000000000bb');
      const asForeign = <Request extends { readonly path: string }>(request: Request) => ({
        ...request,
        headers: { authorization: `Bearer ${bearer}` },
      });
      for (const scope of scopes) {
        const page = pageOf((yield* wire.send(listOf(`limit=10&contentScope=${scope}`))).text);
        const before = wire.calls.length;
        const cursor = yield* wire.send(asForeign(listOf(`limit=10&cursor=${cursorOf(page)}&contentScope=${scope}`)));
        expect([scope, cursor.status, codeOf(cursor.text)]).toStrictEqual([scope, 400, 'REQUEST_INVALID']);
        if (scope !== 'TENANT') {
          const position = yield* wire.send(asForeign(changesOf(`after=${page.changePosition}&contentScope=${scope}`)));
          expect([scope, position.status, codeOf(position.text)]).toStrictEqual([scope, 400, 'REQUEST_INVALID']);
        }
        // Nothing the first Tenant held was sent to any owner on behalf of the foreign credential.
        expect(
          wire.calls.slice(before).filter(({ pathname }) => pathname.endsWith('/reads/published-content-set')),
        ).toStrictEqual([]);
        expect(
          wire.calls.slice(before).filter(({ pathname }) => pathname.endsWith('/reads/content-changes')),
        ).toStrictEqual([]);
      }
      // The Tenant feed's position is the owner's own number, which means something only under the credential that
      // asks: the foreign credential gets its own Tenant's feed, never the first Tenant's.
      const tenantFeed = yield* wire.send(asForeign(changesOf('after=42')));
      expect(tenantFeed.status).toBe(200);
      expect(wire.calls.at(-1)?.headers?.['authorization']).toBe(`Bearer delegated:${foreign.tenantId}`);
    }),
  );
});

const binding: ContentCursorBinding = {
  channel: 'B2C',
  language: 'cs-CZ',
  marketSelector: null,
  scope: 'STOREFRONT',
  sellingLegalEntityId: client.sellingLegalEntityId,
  storefrontAppId: 'shop-a',
  tenantId: client.tenantId,
  useKey: null,
};
const tenantBinding: ContentCursorBinding = { ...binding, scope: 'TENANT' };
const cursorPosition = {
  position: Schema.decodeUnknownSync(PublishedContentSetCursorSchema)(setCursor),
  undecidedUseLeftOut: false,
};

const crypto = Layer.mergeAll(Aead.layerWebCrypto, Mac.layerWebCrypto).pipe(
  Layer.provideMerge(SecureRandom.layerWebCrypto),
  Layer.provideMerge(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({ ONTOS_STOREFRONT_CURSOR_KEY: Buffer.alloc(32, 3).toString('base64') }),
    ),
  ),
);

describe('Scoped Content cursors (#2231)', () => {
  it.effect('opens a cursor only for the scope, Channel and Storefront it was answered for', () =>
    Effect.gen(function* scoped() {
      const key = yield* Aead.key(Aead.aes256Gcm, new Uint8Array(32).fill(7));
      const sealed = yield* sealContentCursor(key, binding, cursorPosition);
      expect(yield* openContentCursor(key, binding, sealed)).toStrictEqual(cursorPosition);
      for (const other of [
        { ...binding, scope: 'CHANNEL' as const },
        { ...binding, scope: 'TENANT' as const },
        { ...binding, channel: 'B2B' as const },
        { ...binding, storefrontAppId: 'shop-b' },
      ]) {
        expect(yield* openContentCursor(key, other, sealed).pipe(Effect.flip)).toBeInstanceOf(ContentCursorRefused);
      }
    }).pipe(Effect.provide(crypto)),
  );

  it.effect('opens a Tenant cursor under the associated data used before scopes, and refuses it to a scoped read', () =>
    Effect.gen(function* legacy() {
      const key = yield* Aead.key(Aead.aes256Gcm, new Uint8Array(32).fill(7));
      const aead = yield* Aead.Aead;
      // The frozen v1's associated data, exactly as it was: seven members, no scope, no Channel.
      const aad = new TextEncoder().encode(
        JSON.stringify([
          'ontos.storefront.content-cursor.v1',
          client.tenantId,
          'shop-a',
          client.sellingLegalEntityId,
          'cs-CZ',
          '',
          '',
        ]),
      );
      const nonce = new Uint8Array(12).fill(5);
      const plaintext = new TextEncoder().encode(JSON.stringify({ expiresAt: 3_600_000, ...cursorPosition }));
      const encrypted = yield* aead.encrypt(key, plaintext, { aad, nonce });
      const bytes = new Uint8Array(nonce.length + encrypted.length);
      bytes.set(nonce);
      bytes.set(encrypted, nonce.length);
      const old = Buffer.from(bytes).toString('base64url');
      expect(yield* openContentCursor(key, tenantBinding, old)).toStrictEqual(cursorPosition);
      expect(yield* openContentCursor(key, binding, old).pipe(Effect.flip)).toBeInstanceOf(ContentCursorRefused);
    }).pipe(Effect.provide(crypto)),
  );
});

describe('Scoped Content change positions (#2231, #2230 R8)', () => {
  it.effect(
    'hands a position out for one Storefront and refuses it to another application, Tenant, scope or Channel',
    () =>
      Effect.gen(function* bound() {
        const key = yield* contentPositionKey;
        const sealed = yield* sealContentPosition(key, binding, 42);
        expect(yield* openContentPosition(key, binding, sealed)).toBe(42);
        for (const other of [
          { ...binding, storefrontAppId: 'shop-b' },
          { ...binding, tenantId: '50000000-0000-4000-8000-0000000000ff' },
          { ...binding, sellingLegalEntityId: '70000000-0000-4000-8000-0000000000ff' },
          { ...binding, scope: 'CHANNEL' as const },
          { ...binding, channel: 'B2B' as const },
        ]) {
          expect(yield* openContentPosition(key, other, sealed).pipe(Effect.flip)).toBeInstanceOf(
            ContentPositionRefused,
          );
        }
        // A plain Tenant number and an edited one are no position of this scope either.
        expect(yield* openContentPosition(key, binding, 42).pipe(Effect.flip)).toBeInstanceOf(ContentPositionRefused);
        expect(yield* openContentPosition(key, binding, sealed + 1).pipe(Effect.flip)).toBeInstanceOf(
          ContentPositionRefused,
        );
      }).pipe(Effect.provide(crypto)),
  );

  it.effect('leaves the Tenant position a plain number and treats 0 as the start of any feed', () =>
    Effect.gen(function* tenant() {
      const key = yield* contentPositionKey;
      expect(yield* sealContentPosition(key, tenantBinding, 42)).toBe(42);
      expect(yield* openContentPosition(key, tenantBinding, 42)).toBe(42);
      expect(yield* openContentPosition(key, binding, 0)).toBe(0);
      expect(yield* openContentPosition(key, binding, yield* sealContentPosition(key, binding, 0))).toBe(0);
      // A scoped feed with no change yet states 0, as a Tenant feed does: "nothing yet" stays recognisable.
      expect(yield* sealContentPosition(key, binding, 0)).toBe(0);
    }).pipe(Effect.provide(crypto)),
  );

  it.effect('refuses a counter whose scoped form would not be a safe integer, and a position beyond it', () =>
    Effect.gen(function* overflow() {
      const key = yield* contentPositionKey;
      expect(yield* sealContentPosition(key, binding, 2 ** 40).pipe(Effect.flip)).toBeInstanceOf(
        ContentPositionRefused,
      );
      expect(yield* openContentPosition(key, binding, Number.MAX_SAFE_INTEGER).pipe(Effect.flip)).toBeInstanceOf(
        ContentPositionRefused,
      );
    }).pipe(Effect.provide(crypto)),
  );
});

const ownerStatus = (code: number) => ({ status: code });

describe('Scoped Content outcomes (#2231)', () => {
  it('maps a 404 of a scoped page or feed to the Storefront no longer being current, and nothing else changes', () => {
    for (const feed of ['set', 'changes'] as const) {
      for (const scope of ['CHANNEL', 'STOREFRONT'] as const) {
        expect(mapContentReadFailure(feed, scope)(ownerStatus(404))).toStrictEqual({ code: 'STOREFRONT_NOT_CURRENT' });
      }
      // The Tenant context, with or without the parameter, keeps answering as it did.
      expect(mapContentReadFailure(feed)(ownerStatus(404))).toStrictEqual({ code: 'CONTENT_UNAVAILABLE' });
      expect(mapContentReadFailure(feed, 'TENANT')(ownerStatus(404))).toStrictEqual({ code: 'CONTENT_UNAVAILABLE' });
    }
    expect(mapContentReadFailure('published', 'STOREFRONT')(ownerStatus(404))).toStrictEqual({
      code: 'CONTENT_NOT_FOUND',
    });
    expect(mapContentReadFailure('set', 'STOREFRONT')(ownerStatus(403))).toStrictEqual({
      code: 'STOREFRONT_NOT_PERMITTED',
    });
    expect(mapContentReadFailure('changes', 'CHANNEL')(ownerStatus(409))).toStrictEqual({
      code: 'CONTENT_CHANGES_RESTART_REQUIRED',
    });
    expect(mapContentReadFailure('set', 'STOREFRONT')(ownerStatus(503))).toStrictEqual({ code: 'CONTENT_UNAVAILABLE' });
  });
});
