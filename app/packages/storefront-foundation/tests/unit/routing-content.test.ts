import { expect, it } from 'effect-rstest';

import {
  OwnerCapabilityMissingError,
  OwnerConfigurationError,
  OwnerUnavailableError,
} from '@app/storefront-foundation/resolution';
import type { ContentFactsQuery } from '@app/storefront-foundation/resolution';
import { resolveRouteTarget, routeTargetKey } from '@app/storefront-foundation/routing';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import { Layer, Effect, Redacted } from 'effect';

import {
  categoryAnswer,
  categoryTarget,
  channelScope,
  content,
  contentRef,
  contentTarget,
  detail,
  disclosed,
  homepageTarget,
  open,
  productRef,
  recordedOwners,
  requestContext,
  secondApplication,
  storefrontScope,
  tenantScope,
  uuid,
  variantRef,
} from './support/routing-fixtures.ts';
import type { RecordedOwners } from './support/routing-fixtures.ts';

const context = requestContext();
const page = contentTarget(12);

const run = (owners: RecordedOwners, target = page, ctx = context) =>
  Effect.flatMap(Layer.build(owners.layer), (facts) =>
    Effect.provideContext(resolveRouteTarget({ context: ctx, target }), facts),
  );

const published = (over: Partial<StorefrontContent> = {}) =>
  recordedOwners({ content: Effect.succeed(disclosed(content(12, over))), gate: open });

// A2-F08, S11, H7: the target is the Content, and only the text the owner published for exactly that use
it.effect('answers a selected and published Content page with that Content and its revision', () =>
  Effect.gen(function* safe() {
    const owners = published();
    const resolution = yield* run(owners);
    expect(resolution.outcome).toBe('SAFE');
    if (resolution.outcome !== 'SAFE' || resolution.family !== 'CONTENT') {
      throw new Error('expected safe Content');
    }
    expect(resolution.target).toEqual(page);
    expect(resolution.content.contentId).toBe(uuid(12));
    expect(resolution.content.revisionId).toBe(uuid(512));
    expect(owners.calls.content).toHaveLength(1);
    expect(owners.calls.content[0]).toMatchObject({
      contentRef: contentRef(12),
      pageUse: { useKey: 'about-us' },
      scope: tenantScope,
    });
    expect(owners.calls.content[0]?.context.language).toBe('cs');
  }),
);

it.effect('asks the gate before it reads and reads nothing of Content that is not disclosed', () =>
  Effect.gen(function* hidden() {
    const owners = recordedOwners({ content: Effect.succeed(disclosed(content(12))) });
    expect(yield* run(owners)).toEqual({ diagnostic: { reason: 'NOT_DISCLOSED' }, outcome: 'MASKED' });
    expect(owners.calls.content).toHaveLength(0);
  }),
);

// A2-F16, PO-4: the exact scope goes to the owner as stated, and no other is asked
it.effect('passes the stated scope on unchanged for every kind of scope', () =>
  Effect.gen(function* scopes() {
    for (const scope of [tenantScope, channelScope, storefrontScope()]) {
      const owners = published();
      yield* run(owners, contentTarget(12, { useKey: 'about-us' }, scope));
      expect(owners.calls.content.map((query) => query.scope)).toEqual([scope]);
    }
  }),
);

// A2-F16, S12-b, IC-d: a scope no owner can answer yet is blocked, and Tenant text never stands in
it.effect('stays blocked for a scoped target and never asks the Tenant instead', () =>
  Effect.gen(function* blocked() {
    for (const scope of [channelScope, storefrontScope()]) {
      const owners = recordedOwners({
        content: (query: ContentFactsQuery) =>
          query.scope.kind === 'TENANT'
            ? Effect.succeed(disclosed(content(12)))
            : Effect.fail(new OwnerCapabilityMissingError({ capability: 'SCOPED_CONTENT', reason: 'not yet' })),
        gate: open,
      });
      const resolution = yield* run(owners, contentTarget(12, { useKey: 'about-us' }, scope));
      expect(resolution).toEqual({
        capability: 'SCOPED_CONTENT',
        diagnostic: { reason: 'OWNER_CAPABILITY_MISSING' },
        outcome: 'CAPABILITY_BLOCKED',
      });
      expect(owners.calls.content).toHaveLength(1);
      expect(owners.calls.content.every((query) => query.scope.kind !== 'TENANT')).toBe(true);
    }
  }),
);

// PO-4: an explicit Tenant use is valid on its own and never stands in for a required scope
it.effect('serves an explicit Tenant use without touching the scoped ones', () =>
  Effect.gen(function* tenantUse() {
    const owners = published();
    expect((yield* run(owners, contentTarget(12, { useKey: 'about-us' }, tenantScope))).outcome).toBe('SAFE');
    expect(owners.calls.content.map((query) => query.scope.kind)).toEqual(['TENANT']);
  }),
);

// PO-AC1: two applications of one Tenant get exactly the text selected for each
it.effect('gives two applications of one Tenant the text selected for each', () =>
  Effect.gen(function* twoApplications() {
    const owners = recordedOwners({
      content: (query: ContentFactsQuery) =>
        Effect.succeed(
          disclosed(
            content(12, {
              revisionId: uuid(
                query.scope.kind === 'STOREFRONT' && query.scope.storefrontAppId === secondApplication.storefrontAppId
                  ? 902
                  : 901,
              ),
              title: query.scope.kind === 'STOREFRONT' ? query.scope.storefrontAppId : 'tenant',
            }),
          ),
        ),
      gate: open,
    });
    const first = yield* run(owners, contentTarget(12, { useKey: 'about-us' }, storefrontScope()));
    const second = yield* run(
      owners,
      contentTarget(12, { useKey: 'about-us' }, storefrontScope(secondApplication.storefrontAppId)),
      requestContext({ app: secondApplication }),
    );
    const titles = [first, second].map((resolution) =>
      resolution.outcome === 'SAFE' && resolution.family === 'CONTENT' ? resolution.content.title : undefined,
    );
    expect(titles).toEqual(['reference-shop', 'second-shop']);
  }),
);

// A2-F16: the Storefront a target names has to be the application's own, and the Channel the request's; both are
// answered alike and only after the gate (routing-review-defects covers the outage and hidden parity)
it.effect('refuses a Storefront or Channel scope that is not the application own', () =>
  Effect.gen(function* foreignScope() {
    const owners = published();
    const otherStorefront = yield* run(
      owners,
      contentTarget(12, { useKey: 'about-us' }, storefrontScope(secondApplication.storefrontAppId)),
    );
    expect(otherStorefront).toEqual({ diagnostic: { reason: 'NOT_DISCLOSED' }, outcome: 'MASKED' });
    const otherChannel = yield* run(
      owners,
      contentTarget(12, { useKey: 'about-us' }, { channel: 'B2B', kind: 'CHANNEL' }),
    );
    expect(otherChannel).toEqual(otherStorefront);
    expect(owners.calls.gate).toHaveLength(2);
    expect(owners.calls.content).toHaveLength(0);
  }),
);

// A2-F08, S12, H7: each owner state stays what it is, and no other revision, variant or language is read
it.effect('keeps every unusable selection apart and reads no fallback', () =>
  Effect.gen(function* unusable() {
    const states = ['NO_SELECTION', 'SELECTED_NOT_PUBLISHED', 'SELECTED_WITHDRAWN', 'CONTENT_NOT_PUBLISHED'] as const;
    for (const state of states) {
      const owners = recordedOwners({ content: Effect.succeed({ outcome: state }), gate: open });
      expect(yield* run(owners)).toEqual({ diagnostic: { reason: state }, outcome: 'CONTENT_UNUSABLE' });
      expect(owners.calls.content).toHaveLength(1);
    }
    const conflict = yield* run(
      recordedOwners({ content: Effect.succeed({ outcome: 'CONFIGURATION_CONFLICT' }), gate: open }),
    );
    expect(conflict).toEqual({
      diagnostic: { reason: 'CONFIGURATION_CONFLICT' },
      outcome: 'CONFIGURATION_CONFLICT',
    });
  }),
);

// P-S05, A2-F08: a missing language is not a fallback
it.effect('answers a missing language as missing and asks for no other language', () =>
  Effect.gen(function* language() {
    const owners = recordedOwners({ content: Effect.succeed({ outcome: 'LANGUAGE_MISSING' }), gate: open });
    expect(yield* run(owners)).toEqual({ diagnostic: { reason: 'LANGUAGE_MISSING' }, outcome: 'LANGUAGE_MISSING' });
    expect(owners.calls.content.map((query) => query.context.language)).toEqual(['cs']);
  }),
);

// D24-2: the answer has to be the Content, use, language and subject asked for
it.effect('stops on an answer that is not the Content, use, language or subject asked for', () =>
  Effect.gen(function* identity() {
    const mismatches: readonly Partial<StorefrontContent>[] = [
      { contentId: uuid(13) },
      { useKey: 'footer' },
      { language: 'en' },
      { subject: { productId: uuid(10) } },
    ];
    for (const wrong of mismatches) {
      expect(yield* run(published(wrong))).toEqual({
        diagnostic: { reason: 'OWNER_RESPONSE_MISMATCH' },
        outcome: 'UNAVAILABLE',
      });
    }
  }),
);

// S14, D24-2: a page does not take the text of an embedded use
it.effect('does not take the footer text for the page', () =>
  Effect.gen(function* embedded() {
    const owners = recordedOwners({
      content: (query: ContentFactsQuery) =>
        Effect.succeed(disclosed(content(12, { useKey: query.pageUse.useKey === 'footer' ? 'footer' : 'about-us' }))),
      gate: open,
    });
    const asPage = yield* run(owners, contentTarget(12, { useKey: 'about-us' }));
    const asFooter = yield* run(owners, contentTarget(12, { useKey: 'footer' }));
    expect(asPage.outcome).toBe('SAFE');
    expect(asFooter.outcome).toBe('SAFE');
    expect(owners.calls.content.map((query) => query.pageUse.useKey)).toEqual(['about-us', 'footer']);
    expect(routeTargetKey(contentTarget(12, { useKey: 'about-us' }))).not.toBe(
      routeTargetKey(contentTarget(12, { useKey: 'footer' })),
    );
  }),
);

// D24-2: the same use key for another Product is another text
it.effect('keeps a Content use of one Product apart from the same key of another', () =>
  Effect.gen(function* subject() {
    const target = contentTarget(12, { subject: productRef(10), useKey: 'about-us' });
    const right = yield* run(published({ subject: { productId: uuid(10) } }), target);
    const wrong = yield* run(published({ subject: { productId: uuid(11) } }), target);
    const absent = yield* run(published(), target);
    expect(right.outcome).toBe('SAFE');
    expect(wrong.outcome).toBe('UNAVAILABLE');
    expect(absent.outcome).toBe('UNAVAILABLE');
    // D24 reads a Variant's Content only under its Product, which a Content route does not name: see D6
    const variant = contentTarget(12, { subject: variantRef(20), useKey: 'about-us' });
    expect((yield* run(published({ subject: { variantId: uuid(20) } }), variant)).outcome).toBe('CAPABILITY_BLOCKED');
  }),
);

// A2-F09, S13: a block, banner or collection is no page
it.effect('does not serve a block, a banner or a collection as a page', () =>
  Effect.gen(function* notPages() {
    for (const kind of ['NAMED_BLOCK', 'BANNER', 'COLLECTION', 'MARKETING_COPY'] as const) {
      expect(yield* run(published({ kind }))).toEqual({
        diagnostic: { reason: 'OWNER_CONFIGURATION' },
        outcome: 'UNAVAILABLE',
      });
    }
    for (const kind of ['PAGE', 'ARTICLE', 'SERVICE_PAGE', 'LEGAL_PAGE'] as const) {
      expect((yield* run(published({ kind }))).outcome).toBe('SAFE');
    }
  }),
);

it.effect('keeps an outage and a configuration failure apart from a refusal', () =>
  Effect.gen(function* failures() {
    const down = yield* run(
      recordedOwners({ content: Effect.fail(new OwnerUnavailableError({ reason: 'x' })), gate: open }),
    );
    const misconfigured = yield* run(
      recordedOwners({ content: Effect.fail(new OwnerConfigurationError({ reason: 'x' })), gate: open }),
    );
    expect(down).toEqual({ diagnostic: { reason: 'OWNER_UNAVAILABLE' }, outcome: 'UNAVAILABLE' });
    expect(misconfigured).toEqual({ diagnostic: { reason: 'OWNER_CONFIGURATION' }, outcome: 'UNAVAILABLE' });
  }),
);

// IC-a, IC-b, S10: no owner publishes a Category, so the seam answers what is missing
it.effect('blocks a Category target on the missing public read and never builds one from a Product', () =>
  Effect.gen(function* category() {
    const owners = recordedOwners({
      category: Effect.fail(
        new OwnerCapabilityMissingError({ capability: 'PRODUCT_CATEGORY_PUBLIC_READ', reason: 'x' }),
      ),
      gate: open,
      product: Effect.succeed(disclosed(detail(10, [20]))),
    });
    const resolution = yield* resolveRouteTarget({ context, target: categoryTarget(11) }).pipe(
      Effect.provideContext(yield* Layer.build(owners.layer)),
    );
    expect(resolution).toEqual({
      capability: 'PRODUCT_CATEGORY_PUBLIC_READ',
      diagnostic: { reason: 'OWNER_CAPABILITY_MISSING' },
      outcome: 'CAPABILITY_BLOCKED',
    });
    expect(owners.calls.category).toHaveLength(1);
    expect(owners.calls.product).toHaveLength(0);
    expect(owners.calls.content).toHaveLength(0);
  }),
);

it.effect('answers a Category the owner discloses with its id, language and name only', () =>
  Effect.gen(function* category() {
    const owners = recordedOwners({ category: Effect.succeed(categoryAnswer(11)), gate: open });
    const resolution = yield* resolveRouteTarget({ context, target: categoryTarget(11) }).pipe(
      Effect.provideContext(yield* Layer.build(owners.layer)),
    );
    expect(resolution).toEqual({
      category: { categoryId: uuid(11), language: 'cs', name: 'Nářadí' },
      family: 'PRODUCT_CATEGORY',
      outcome: 'SAFE',
      target: categoryTarget(11),
    });
  }),
);

// A2-F09: the homepage is the application's own root, not an owner Resource
it.effect('serves the homepage without asking any owner', () =>
  Effect.gen(function* homepage() {
    const owners = recordedOwners();
    const resolution = yield* resolveRouteTarget({ context, target: homepageTarget }).pipe(
      Effect.provideContext(yield* Layer.build(owners.layer)),
    );
    expect(resolution).toEqual({ family: 'HOMEPAGE', outcome: 'SAFE', target: homepageTarget });
    expect(owners.calls.gate).toHaveLength(0);
    expect(owners.calls.product).toHaveLength(0);
    expect(owners.calls.content).toHaveLength(0);
    expect(owners.calls.category).toHaveLength(0);
  }),
);

// A2-F11: a request never gains a session it was not given, and one it has is passed to the owner as given
it.effect('passes the session of the request to the owners and invents none', () =>
  Effect.gen(function* session() {
    const anonymous = published();
    yield* run(anonymous);
    expect(anonymous.calls.gate[0]).not.toHaveProperty('customerSession');
    expect(anonymous.calls.content[0]).not.toHaveProperty('customerSession');
    const signedIn = published();
    const customerSession = Redacted.make('session-token');
    yield* resolveRouteTarget({ context, customerSession, target: page }).pipe(
      Effect.provideContext(yield* Layer.build(signedIn.layer)),
    );
    expect(signedIn.calls.gate[0]?.customerSession).toBe(customerSession);
    expect(signedIn.calls.content[0]?.customerSession).toBe(customerSession);
  }),
);
