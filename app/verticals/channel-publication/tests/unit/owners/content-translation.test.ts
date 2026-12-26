import { Predicate, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ApplicationRefSchema } from '../../../src/domain/context.ts';
import { ItemIdentitySchema, itemIdentityKey } from '../../../src/domain/items.ts';
import type { RouteTarget } from '../../../src/domain/items.ts';
import { decodeChangesPosition, decodeSetCursor, encodeChangesPosition } from '../../../src/owners/content/cursor.ts';
import {
  contentChangesRequestOf,
  translateChangesFailure,
  translateContentChanges,
} from '../../../src/owners/content/content-changes.ts';
import { HELD_COPY_AFTER_FAILURE, stopRuleOf } from '../../../src/owners/content/failures.ts';
import type { ContentOperation } from '../../../src/owners/content/failures.ts';
import {
  publishedContentRequestOf,
  translatePublishedContent,
  translatePublishedContentFailure,
} from '../../../src/owners/content/published-content.ts';
import {
  foreignSetCursor,
  publishedContentSetRequestOf,
  translateSetFailure,
  translateSetPage,
} from '../../../src/owners/content/published-content-set.ts';
import { CONTENT_READ_SCOPES, requestContextOf, routeScopeOf } from '../../../src/owners/content/scope.ts';
import type { ContentReadScope } from '../../../src/owners/content/scope.ts';
import { feedContext, now, otherApplication as encodedOther } from '../domain/fixtures.ts';
import {
  changes,
  id,
  lastPage,
  malformedSetPage,
  midPage,
  proof,
  publishedEntry,
  publishedUse,
  selectionChange,
  shownNothing,
  tenantId,
  traverse,
  unpublishedUse,
} from '../../support/content-owner.fixture.ts';
import { expectTagged } from '../../support/tagged.ts';
import type { EncodedChange } from '../../support/content-owner.fixture.ts';

/*
 * The translation of the published Content contracts (`content-contracts`) into port outcomes (#1722). Every answer is
 * decoded by Content's own schema before it is translated, and every result here is a Channel Publication proof: no real
 * Content was asked.
 */

const channel = 'B2C' as const;
const { application } = feedContext();
const otherApplication = Schema.decodeUnknownSync(ApplicationRefSchema)(encodedOther);
const innerCursor = Result.getOrThrow(Result.fromNullishOr(midPage([], 1).nextCursor, () => 'no cursor'));
const every = <A>(values: readonly A[], check: (value: A) => boolean) => values.every(check);

const routesOf = (outcome: { readonly _tag: string; readonly items?: readonly { readonly route: RouteTarget }[] }) =>
  outcome.items?.map(({ route }) => route) ?? [];

const expectTags = (values: readonly { readonly _tag: string }[], tags: readonly string[]): void => {
  expect(values).toHaveLength(tags.length);
  for (const [index, value] of values.entries()) {
    expectTagged(value, tags[index] ?? '');
  }
};

const contentScopesOf = (routes: readonly RouteTarget[]) =>
  routes.flatMap((route) => (Predicate.isTagged(route, 'ContentRoute') ? [route.scope] : []));

const pointRequest = (scope: ContentReadScope, pinned: boolean) => {
  const expectedContentRef = {
    moduleId: 'commerce.content',
    resourceId: id(1),
    resourceType: 'commerce.content.content',
    tenantId,
  } as const;
  const ask = { language: 'cs', use: { useKey: 'about-us' } };
  return Result.getOrThrow(
    publishedContentRequestOf(scope, application, channel, pinned ? { ...ask, expectedContentRef } : ask),
  );
};

const readUnpublished = (outcome: Parameters<typeof unpublishedUse>[0]) =>
  translatePublishedContent({ now, request: pointRequest('TENANT', true), response: unpublishedUse(outcome, 7, 1) });

const readNotFound = (scope: ContentReadScope, expected: boolean) =>
  translatePublishedContent({ now, request: pointRequest(scope, expected), response: unpublishedUse('NOT_FOUND') });

const askOn422 = (operation: ContentOperation, continued: boolean) => stopRuleOf({ continued, operation, status: 422 });

const askOn409 = (operation: ContentOperation) => stopRuleOf({ continued: true, operation, status: 409 });

const readChanges = (
  list: readonly EncodedChange[],
  nextPosition = 20,
  complete = true,
  scope: ContentReadScope = 'TENANT',
) => translateContentChanges({ application, channel, now, response: changes(list, nextPosition, complete), scope });

const completePages = () => [
  lastPage([publishedEntry(1, 'about-us')], 10),
  lastPage([publishedEntry(2, 'delivery')], 10),
  lastPage([publishedEntry(3, 'returns')], 12, proof({ boundary: '2026-12-11T12:00:00Z' })),
];

describe('Content scopes (#1722)', () => {
  it('states exactly the target of each scope and labels a route with the scope it was read for', () => {
    expect(requestContextOf('TENANT', application, channel)).toEqual(Result.succeed({}));
    expect(requestContextOf('CHANNEL', application, channel)).toEqual(Result.succeed({ channel }));
    expect(requestContextOf('STOREFRONT', application, channel)).toEqual(
      Result.succeed({ channel, storefrontAppId: application.storefrontAppId }),
    );
    expectTagged(routeScopeOf('TENANT', application, channel), 'TenantContentScope');
    expectTagged(routeScopeOf('CHANNEL', application, channel), 'ChannelContentScope', { channel });
    expectTagged(routeScopeOf('STOREFRONT', application, channel), 'StorefrontContentScope', {
      channel,
      storefrontAppId: application.storefrontAppId,
    });
  });

  it('builds the exact typed requests the owner contract declares, each naming the publication it builds', () => {
    const publication = { channel, ...application };
    const start = decodeSetCursor(undefined, application, channel);
    expect(Result.isSuccess(start) && publishedContentSetRequestOf(start.success, application, channel)).toEqual(
      Result.succeed({ context: {}, publication }),
    );
    expect(
      publishedContentRequestOf('STOREFRONT', application, channel, { language: 'cs', use: { useKey: 'about-us' } }),
    ).toEqual(
      Result.succeed({
        context: { channel, storefrontAppId: application.storefrontAppId },
        language: 'cs',
        publication,
        use: { useKey: 'about-us' },
      }),
    );
    expect(contentChangesRequestOf('CHANNEL', application, channel, 5)).toEqual(
      Result.succeed({ after: 5, context: { channel }, publication }),
    );
  });
});

describe('published-content-set (#1722)', () => {
  it('reads the three scopes of an application and states completeness only when every scope did', () => {
    const seen = traverse(completePages(), application, channel);
    expectTags(seen, ['MorePages', 'MorePages', 'FinalPage']);
    const last = seen.at(-1);
    expectTagged(last ?? { _tag: 'NOTHING' }, 'FinalPage');
    expect(last).toMatchObject({
      completeness: {
        _tag: 'SetComplete',
        evidence: {
          contractVersion: '1',
          owner: 'CONTENT',
          reference: 'commerce.content.api.published-content-set:TENANT@10,CHANNEL@10,STOREFRONT@12',
        },
      },
    });
    // The Storefront owner's confirmation ends at its own bound, and the evidence carries it: no TTL is invented.
    expect(last).toMatchObject({ completeness: { evidence: { validUntil: expect.anything() } } });
  });

  it('labels every route with the scope it was read for, so a Tenant answer is never a Storefront selection', () => {
    const seen = traverse(completePages(), application, channel);
    expectTags(contentScopesOf(seen.flatMap(routesOf)), [
      'TenantContentScope',
      'ChannelContentScope',
      'StorefrontContentScope',
    ]);
  });

  it('does not state completeness when the Storefront scope finished without it, and still returns what it read', () => {
    const seen = traverse(
      [
        lastPage([publishedEntry(1, 'about-us')], 10),
        lastPage([], 10),
        lastPage([publishedEntry(3, 'returns')], 12, 'none'),
      ],
      application,
      channel,
    );
    expectTagged(seen.at(-1) ?? { _tag: 'NOTHING' }, 'FinalPage');
    expect(seen.at(-1)).toMatchObject({ completeness: { _tag: 'SetNotEstablished' } });
    expect(seen.flatMap(routesOf)).toHaveLength(2);
  });

  it('does not state completeness while a scope is still mid-traversal and a page cannot claim it', () => {
    const seen = traverse([midPage([publishedEntry(1, 'about-us')], 10)], application, channel);
    expectTagged(seen.at(0) ?? { _tag: 'NOTHING' }, 'MorePages');
    expectTagged(
      translateSetPage({
        application,
        channel,
        now,
        response: malformedSetPage({ completeness: proof(), nextCursor: innerCursor, traversalFinished: false }),
        state: Result.getOrThrow(decodeSetCursor(undefined, application, channel)),
      }),
      'Unverifiable',
      { reason: 'OWNER_CONFLICT' },
    );
  });

  it('refuses a page that contradicts the traversal rules instead of guessing', () => {
    const state = Result.getOrThrow(decodeSetCursor(undefined, application, channel));
    const cases = [malformedSetPage({ nextCursor: innerCursor }), malformedSetPage({ traversalFinished: false })];
    for (const response of cases) {
      expectTagged(translateSetPage({ application, channel, now, response, state }), 'Unverifiable', {
        reason: 'OWNER_CONFLICT',
      });
    }
  });

  it('keeps a page that Content shows nothing for out of the set, and a conflict makes the set unestablished', () => {
    const entries = [
      publishedEntry(1, 'about-us'),
      publishedEntry(2, 'product-text', 'cs', {
        moduleId: 'commerce.catalog',
        resourceId: id(5),
        resourceType: 'commerce.catalog.product',
        tenantId: id(900),
      }),
      shownNothing('SELECTED_NOT_PUBLISHED', 'draft-page'),
      shownNothing('SELECTED_WITHDRAWN', 'old-page'),
      shownNothing('NO_SELECTION', 'unused'),
    ];
    const clean = traverse([lastPage(entries, 1), lastPage([], 1), lastPage([], 1)], application, channel);
    expect(clean.flatMap(routesOf)).toHaveLength(1);
    expect(clean.at(-1)).toMatchObject({ completeness: { _tag: 'SetComplete' } });
    const conflicted = traverse(
      [lastPage([...entries, shownNothing('CONFIGURATION_CONFLICT', 'twice')], 1), lastPage([], 1), lastPage([], 1)],
      application,
      channel,
    );
    expect(conflicted.at(-1)).toMatchObject({ completeness: { _tag: 'SetNotEstablished' } });
  });

  it('refuses a cursor of another application, another Channel or another kind before Content is asked', () => {
    const seen = traverse([midPage([], 3)], application, channel);
    const [issued] = seen;
    expectTagged(issued ?? { _tag: 'NOTHING' }, 'MorePages');
    const cursor = Predicate.isTagged(issued, 'MorePages') ? issued.next : undefined;
    expect(Result.isSuccess(decodeSetCursor(cursor, application, channel))).toBe(true);
    expect(decodeSetCursor(cursor, otherApplication, channel)).toEqual(Result.fail('FOREIGN'));
    expect(decodeSetCursor(cursor, application, 'B2B')).toEqual(Result.fail('FOREIGN'));
    const position = Result.getOrThrow(Result.fromOption(encodeChangesPosition(application, channel, 3), () => 'none'));
    expect(decodeSetCursor(position, application, channel)).toEqual(Result.fail('KIND'));
    expect(decodeChangesPosition(position, otherApplication, channel, 'TENANT')).toEqual(Result.fail('FOREIGN'));
    expectTagged(foreignSetCursor(now), 'IncompleteTraversal', { reason: 'CURSOR_FOREIGN' });
  });
});

describe('published-content (#1722)', () => {
  it('carries identifiers only, never the text of a Content', () => {
    const outcome = translatePublishedContent({
      now,
      request: pointRequest('TENANT', true),
      response: publishedUse(1),
    });
    expectTagged(outcome, 'Usable');
    expect(Object.keys(Predicate.isTagged(outcome, 'Usable') ? outcome.value : {}).toSorted()).toEqual([
      'changePosition',
      'contentId',
      'language',
      'revisionId',
      'scope',
      'variantId',
    ]);
  });

  it('keeps every unpublished outcome an owner statement, and fills in no language', () => {
    expectTagged(readUnpublished('SELECTED_NOT_PUBLISHED'), 'Absent', { reason: 'NOT_PUBLIC' });
    expectTagged(readUnpublished('SELECTED_WITHDRAWN'), 'Absent', { reason: 'NOT_PUBLIC' });
    expectTagged(readUnpublished('NO_SELECTION'), 'Absent', { reason: 'NOT_FOUND' });
    expectTagged(readUnpublished('LANGUAGE_MISSING'), 'Absent', { reason: 'NOT_FOUND' });
    expectTagged(readUnpublished('CONFIGURATION_CONFLICT'), 'Unverifiable', { reason: 'OWNER_CONFLICT' });
  });

  it('stops the whole context of every scope on NOT_FOUND without an expected Content, and only then', () => {
    // Content confirms the publication for every scope, so an unconfirmed one answers NOT_FOUND in all of them.
    for (const scope of CONTENT_READ_SCOPES) {
      expectTagged(readNotFound(scope, false), 'OwnerRefused', { reason: 'SCOPE_MISMATCH' });
      expectTagged(readNotFound(scope, true), 'Unverifiable', { reason: 'INDETERMINATE' });
    }
  });
});

describe('D23 stop rules (#1722)', () => {
  const statuses = [undefined, 400, 401, 403, 404, 409, 422, 500, 503] as const;
  const operations: readonly ContentOperation[] = ['published-content', 'published-content-set', 'content-changes'];

  it('answers 403 by stopping the whole context, for every operation', () => {
    for (const operation of operations) {
      expectTagged(stopRuleOf({ continued: false, operation, status: 403 }), 'StopWholeContext', {
        because: 'CALLER_REFUSED',
      });
    }
  });

  it('stops the whole context on 404, which says the publication is no longer confirmed', () => {
    for (const operation of operations) {
      expectTagged(stopRuleOf({ continued: false, operation, status: 404 }), 'StopWholeContext', {
        because: 'PUBLICATION_NOT_CONFIRMED',
      });
    }
  });

  it('treats 503, 500 and no answer as unknown, never as an empty selection', () => {
    for (const operation of operations) {
      for (const status of [undefined, 500, 503] as const) {
        expectTagged(stopRuleOf({ continued: true, operation, status }), 'NothingLearned', {
          because: 'OWNER_UNAVAILABLE',
        });
      }
    }
  });

  it('serves nothing for a use on 422 of the read, restarts a traversal on 422 of the set, and learns nothing on the feed', () => {
    expectTagged(askOn422('published-content', false), 'NothingForUse');
    expectTagged(askOn422('published-content-set', true), 'RestartTraversal');
    expectTagged(askOn422('published-content-set', false), 'NothingLearned', { because: 'REQUEST_REFUSED' });
    expectTagged(askOn422('content-changes', true), 'NothingLearned', { because: 'REQUEST_REFUSED' });
  });

  it('drops the position and bootstraps again on 409 of the change feed, and calls 409 of a read a contradiction', () => {
    expectTagged(askOn409('content-changes'), 'DropAndBootstrap');
    expectTagged(askOn409('published-content'), 'OwnerContradictsContract');
    expectTagged(askOn409('published-content-set'), 'OwnerContradictsContract');
  });

  it('never yields a usable outcome from a failure, so no held copy is served until a read confirms it', () => {
    expect(HELD_COPY_AFTER_FAILURE).toBe('NOT_SERVED_UNTIL_CONFIRMED');
    const state = Result.getOrThrow(decodeSetCursor(undefined, application, channel));
    const usable = new Set(['Usable', 'FinalPage', 'MorePages']);
    for (const status of statuses) {
      for (const scope of CONTENT_READ_SCOPES) {
        const set = translateSetFailure({ now, state: { ...state, scope }, status });
        const one = translatePublishedContentFailure({ now, status });
        const feed = translateChangesFailure({ now, status });
        expect(every([set._tag, one._tag, feed._tag], (tag) => !usable.has(tag))).toBe(true);
      }
    }
  });

  it('translates the stops into the port outcomes that stop a context', () => {
    const state = Result.getOrThrow(decodeSetCursor(undefined, application, channel));
    expectTagged(translateSetFailure({ now, state, status: 403 }), 'OwnerRefused', { reason: 'NOT_PERMITTED' });
    expectTagged(translateSetFailure({ now, state: { ...state, scope: 'STOREFRONT' }, status: 404 }), 'OwnerRefused', {
      reason: 'SCOPE_MISMATCH',
    });
    expectTagged(translateSetFailure({ now, state, status: 401 }), 'Unverifiable', { reason: 'NOT_ADMITTED' });
    expectTagged(translateSetFailure({ now, state, status: 503 }), 'Unverifiable', { reason: 'OWNER_UNAVAILABLE' });
    expectTagged(translateSetFailure({ now, state, status: 400 }), 'Unverifiable', { reason: 'INDETERMINATE' });
    expectTagged(
      translateSetFailure({ now, state: { ...state, inner: innerCursor }, status: 422 }),
      'IncompleteTraversal',
      { reason: 'CURSOR_FOREIGN' },
    );
    expectTagged(translateChangesFailure({ now, status: 409 }), 'SignalPositionLost');
    expectTagged(translateChangesFailure({ now, status: 403 }), 'OwnerRefused');
    expectTagged(translatePublishedContentFailure({ now, status: 422 }), 'Unverifiable', {
      reason: 'INDETERMINATE',
    });
  });
});

describe('content-changes (#1722)', () => {
  it('names the exact item of a selection change and revalidates the application for every other kind', () => {
    const outcome = readChanges([
      selectionChange(),
      {
        changePosition: 12,
        contentId: id(71),
        kind: 'PUBLICATION_CHANGED',
        revisionId: id(1071),
        variantId: id(2071),
      },
      { changePosition: 13, hostKey: 'a'.repeat(64), kind: 'EXTERNAL_DOMAIN_CHANGED' },
    ]);
    expectTagged(outcome, 'Usable');
    const signals = Predicate.isTagged(outcome, 'Usable') ? outcome.value.signals : [];
    expectTags(
      signals.map(({ scope }) => scope),
      ['ChangedItem', 'ChangedApplication', 'ChangedApplication'],
    );
    const expected = itemIdentityKey(
      Schema.decodeUnknownSync(ItemIdentitySchema)({
        _tag: 'RouteItem',
        language: 'cs',
        route: { _tag: 'ContentRoute', contentId: id(70), pageUse: 'about-us', scope: { _tag: 'TenantContentScope' } },
      }),
    );
    expect(signals[0]?.scope).toMatchObject({ itemKey: expected });
  });

  it('revalidates the whole application when a use switches from one Variant to another (stale route of the old Content)', () => {
    // A -> B: only B's Content is named, so naming B's route alone would leave A's route in the sitemap.
    const outcome = readChanges([
      selectionChange({ contentId: id(71), previousVariantId: id(2070), variantId: id(2071) }),
    ]);
    const signals = Predicate.isTagged(outcome, 'Usable') ? outcome.value.signals : [];
    expectTags(
      signals.map(({ scope }) => scope),
      ['ChangedApplication'],
    );
  });

  it('revalidates the whole application when the change cannot be named safely', () => {
    const outcome = readChanges([
      selectionChange({ target: { channel: 'B2B', kind: 'CHANNEL' } }),
      {
        changePosition: 14,
        kind: 'SELECTION_CHANGED',
        language: 'cs',
        target: { kind: 'TENANT' },
        use: { useKey: 'about-us' },
      },
      selectionChange({
        use: {
          subject: {
            moduleId: 'commerce.catalog',
            resourceId: id(5),
            resourceType: 'commerce.catalog.product',
            tenantId: id(900),
          },
          useKey: 'x',
        },
      }),
    ]);
    const signals = Predicate.isTagged(outcome, 'Usable') ? outcome.value.signals : [];
    expectTags(
      signals.map(({ scope }) => scope),
      ['ChangedApplication', 'ChangedApplication', 'ChangedApplication'],
    );
  });

  it('is a reason to read again and carries no content, price or grant', () => {
    const outcome = readChanges([selectionChange()]);
    const [signal] = Predicate.isTagged(outcome, 'Usable') ? outcome.value.signals : [];
    expect(Object.keys(signal ?? {}).toSorted()).toEqual(['observedAt', 'owner', 'position', 'scope']);
  });

  it('continues only while Content says more changes remain, and gives the resume position of a finished read', () => {
    const more = readChanges([selectionChange()], 30, false);
    expect(Predicate.isTagged(more, 'Usable') && 'next' in more.value && !('resume' in more.value)).toBe(true);
    const done = readChanges([selectionChange()], 30, true);
    expect(Predicate.isTagged(done, 'Usable') && 'resume' in done.value && !('next' in done.value)).toBe(true);
    const resume = Predicate.isTagged(done, 'Usable') && 'resume' in done.value ? done.value.resume : undefined;
    expect(resume).toBeDefined();
    expect(Result.getOrThrow(decodeChangesPosition(resume, application, channel, 'TENANT'))).toBe(30);
  });

  it('keeps a position of one scope from being read on in another, while a change keeps one name', () => {
    const done = readChanges([selectionChange()], 30, true);
    const value = Predicate.isTagged(done, 'Usable') ? done.value : undefined;
    const resume = value !== undefined && 'resume' in value ? value.resume : undefined;
    expect(decodeChangesPosition(resume, application, channel, 'CHANNEL')).toEqual(Result.fail('FOREIGN'));
    const inChannel = readChanges([selectionChange()], 30, true, 'CHANNEL');
    expect(Predicate.isTagged(inChannel, 'Usable') ? inChannel.value.signals[0]?.position : undefined).toBe(
      value?.signals[0]?.position,
    );
  });
});
